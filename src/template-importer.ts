import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { readManifest, writeManifest } from './manifest.js';
import { MANIFEST_FILENAME } from './constants.js';
import { isOrientation, isPageFormat } from './format-resolver.js';
import { TEMPLATE_SLUG_RE } from './project-files.js';
import {
	assertSafeRelativePath,
	isSafeDottedSegment,
	isSafeSegment,
	resolveInside,
	resolveWritable,
	safeWriteFile,
} from './security/paths.js';

export interface TemplateSource {
	owner: string;
	repo: string;
}

export interface TemplateRef {
	collection: string;
	name: string;
}

export interface IndexCollection {
	title: string;
	description: string;
	templates: Array<{ name: string; description: string }>;
}

export interface TemplateIndex {
	$schema?: string;
	collections: Record<string, IndexCollection>;
}

export interface TemplateManifestFontEntry {
	family: string;
	src: string;
	weight: number;
	style?: string;
	[key: string]: unknown;
}

export interface TemplateManifest {
	template: {
		name: string;
		template: string;
		mock: string;
		format?: string;
		orientation?: string;
	};
	images?: string[];
	fonts?: TemplateManifestFontEntry[];
	/** The `.css` files of the template's folder: a raw URL cannot list one. */
	styles?: string[];
}

export type ConflictResolution = 'overwrite' | 'duplicate' | 'skip';

export interface ConflictInfo {
	type: 'font' | 'image';
	filename: string;
	destPath: string;
	sourceContent: Buffer;
	destContent: Buffer;
}

export type ConflictHandler = (info: ConflictInfo) => Promise<ConflictResolution>;
export type Fetcher = (url: string) => Promise<Response>;

export interface ImportTemplateOptions {
	source?: TemplateSource;
	templateRef: TemplateRef;
	destTemplateName?: string;
	projectDir: string;
	fetcher?: Fetcher;
	homeDir?: string;
	noCache?: boolean;
	onConflict?: ConflictHandler;
}

export interface ImportTemplateResult {
	destTemplateName: string;
	copiedImages: string[];
	copiedFonts: string[];
}

export const DEFAULT_SOURCE: TemplateSource = { owner: 'poli-page', repo: 'templates' };

const RAW_GITHUB = 'https://raw.githubusercontent.com';
const GITHUB_API = 'https://api.github.com';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SOURCE_RE = /^(?:github:)?([^/:]+)\/([^/:]+)$/;
const TEMPLATE_REF_RE = /^([^/]+)\/([^/]+)$/;

export function parseSource(spec: string): TemplateSource {
	const m = spec.match(SOURCE_RE);
	// Owner and repo are segments of the fetch URLs and of the cache path.
	if (!m || !isSafeDottedSegment(m[1]) || !isSafeDottedSegment(m[2])) {
		throw new Error(`Invalid source format. Expected github:<owner>/<repo>, got "${spec}".`);
	}
	return { owner: m[1], repo: m[2] };
}

export function parseTemplateRef(spec: string): TemplateRef {
	const m = spec.match(TEMPLATE_REF_RE);
	if (!m || spec.split('/').length !== 2) {
		throw new Error(
			`Invalid template reference. Expected <collection>/<template>, got "${spec}".`
		);
	}
	return { collection: m[1], name: m[2] };
}

export interface FetchOptions {
	fetcher?: Fetcher;
	homeDir?: string;
	noCache?: boolean;
}

/**
 * Fetch and parse the source repo's `index.json`. Used by `importTemplate`
 * for validation, and by the interactive prompt to populate collection
 * and template choices.
 */
export async function fetchTemplateIndex(
	source: TemplateSource = DEFAULT_SOURCE,
	options: FetchOptions = {}
): Promise<TemplateIndex> {
	return fetchJson(source, 'index.json', options, parseTemplateIndex);
}

// Collection keys and template names become path segments of the fetch URLs,
// the cache and the project: refuse the whole index on the first bad one.
function parseTemplateIndex(data: unknown): TemplateIndex {
	const index = data as TemplateIndex;
	for (const [key, coll] of Object.entries(index.collections ?? {})) {
		if (!isSafeSegment(key)) {
			throw new Error(
				`Unsafe collection name ${JSON.stringify(key)} in the source index.json.`
			);
		}
		for (const t of coll.templates ?? []) {
			if (!isSafeSegment(t.name)) {
				throw new Error(
					`Unsafe template name ${JSON.stringify(t.name)} in collection "${key}" of the source index.json.`
				);
			}
		}
	}
	return index;
}

function parseTemplateManifest(data: unknown): TemplateManifest {
	const manifest = data as TemplateManifest;
	assertSafeRelativePath(manifest.template?.template, 'template.template');
	assertSafeRelativePath(manifest.template?.mock, 'template.mock');
	// Copied into poli-page.json as they are, which refuses an unknown one.
	const { format, orientation } = manifest.template;
	if (format !== undefined && (typeof format !== 'string' || !isPageFormat(format))) {
		throw new Error(
			`Unsafe template.format ${JSON.stringify(format)}: not a known page format.`
		);
	}
	if (
		orientation !== undefined &&
		(typeof orientation !== 'string' || !isOrientation(orientation))
	) {
		throw new Error(
			`Unsafe template.orientation ${JSON.stringify(orientation)}: expected portrait or landscape.`
		);
	}
	for (const field of ['fonts', 'images', 'styles'] as const) {
		if (manifest[field] !== undefined && !Array.isArray(manifest[field])) {
			throw new Error(
				`Unsafe ${field}[]: expected an array, got ${JSON.stringify(manifest[field])}.`
			);
		}
	}
	for (const font of manifest.fonts ?? []) assertSafeRelativePath(font?.src, 'fonts[].src');
	for (const img of manifest.images ?? []) assertSafeRelativePath(img, 'images[]');
	for (const style of manifest.styles ?? []) {
		if (!isSafeSegment(style) || extname(style) !== '.css') {
			throw new Error(
				`Unsafe styles[] ${JSON.stringify(style)}: expected a .css file of the template's folder.`
			);
		}
	}
	return manifest;
}

async function fetchJson<T>(
	source: TemplateSource,
	relativePath: string,
	options: FetchOptions,
	parse: (data: unknown) => T
): Promise<T> {
	let parsed: T | undefined;
	await fetchRaw(source, relativePath, options, (buf) => {
		parsed = parse(JSON.parse(buf.toString('utf-8')));
	});
	return parsed as T;
}

/**
 * `accept` runs on the content, cached or fetched, and throws to refuse it;
 * refused content is never written to the cache.
 */
async function fetchRaw(
	source: TemplateSource,
	relativePath: string,
	options: FetchOptions,
	accept?: (buf: Buffer) => void
): Promise<Buffer> {
	const fetcher = options.fetcher ?? ((url: string) => fetch(url));
	const cachePath = await resolveInside(
		join(options.homeDir ?? homedir(), '.polipage', 'cache'),
		join(source.owner, source.repo, 'main', relativePath)
	);

	if (!options.noCache) {
		let cached: Buffer | undefined;
		try {
			const s = await stat(cachePath);
			if (Date.now() - s.mtimeMs < CACHE_TTL_MS) {
				cached = await readFile(cachePath);
			}
		} catch {
			// cache miss
		}
		if (cached) {
			accept?.(cached);
			return cached;
		}
	}

	const url = `${RAW_GITHUB}/${encodePath(`${source.owner}/${source.repo}/main/${relativePath}`)}`;
	const response = await fetcher(url);
	if (!response.ok) {
		throw new Error(
			`Failed to fetch ${relativePath} from ${source.owner}/${source.repo} (HTTP ${response.status}).`
		);
	}

	const buffer = Buffer.from(await response.arrayBuffer());
	accept?.(buffer);

	try {
		await mkdir(dirname(cachePath), { recursive: true });
		await writeFile(cachePath, buffer);
	} catch {
		// cache write failure is non-fatal
	}

	return buffer;
}

function encodePath(p: string): string {
	return p.split('/').map(encodeURIComponent).join('/');
}

export async function importTemplate(
	options: ImportTemplateOptions
): Promise<ImportTemplateResult> {
	const source = options.source ?? DEFAULT_SOURCE;
	const ref = options.templateRef;
	const destName = options.destTemplateName ?? ref.name;
	if (!TEMPLATE_SLUG_RE.test(destName)) {
		throw new Error(
			`Invalid template name ${JSON.stringify(destName)}: use lowercase letters, digits and "-".`
		);
	}
	const fetchOpts: FetchOptions = {
		fetcher: options.fetcher,
		homeDir: options.homeDir,
		noCache: options.noCache,
	};

	// 1. Fetch + validate index
	const index = await fetchJson(source, 'index.json', fetchOpts, parseTemplateIndex);
	const coll = Object.hasOwn(index.collections ?? {}, ref.collection)
		? index.collections[ref.collection]
		: undefined;
	if (!coll) {
		throw new Error(
			`Unknown collection "${ref.collection}" in source ${source.owner}/${source.repo}.`
		);
	}
	if (!coll.templates.some((t) => t.name === ref.name)) {
		throw new Error(
			`Template "${ref.name}" not found in collection "${ref.collection}". Available: ${coll.templates.map((t) => t.name).join(', ')}.`
		);
	}

	// 2. Check destination doesn't already exist in the project
	const destDir = await resolveInside(options.projectDir, join('templates', destName));
	// The import rewrites this root file: refuse a symlink out of the project
	// before anything is written.
	await resolveInside(options.projectDir, MANIFEST_FILENAME);
	if (existsSync(destDir)) {
		throw new Error(
			`Template "${destName}" already exists in this project. Pick a different --template-name or remove the existing folder.`
		);
	}

	// 3. Fetch the per-template manifest + body files + style sheets
	const tplBase = `${ref.collection}/templates/${ref.name}`;
	const tplManifest = await fetchJson(
		source,
		`${tplBase}/manifest.json`,
		fetchOpts,
		parseTemplateManifest
	);
	// Resolve every asset destination before the first write, so a symlink
	// out of the project refuses the import with nothing written.
	const assetsDir = await resolveInside(options.projectDir, 'assets');
	const destFontPaths: string[] = [];
	for (const font of tplManifest.fonts ?? []) {
		destFontPaths.push(await resolveInside(assetsDir, font.src));
	}
	const destImgPaths: string[] = [];
	for (const imgFile of tplManifest.images ?? []) {
		destImgPaths.push(await resolveInside(assetsDir, join('images', imgFile)));
	}

	const htmlBuf = await fetchRaw(
		source,
		`${tplBase}/${tplManifest.template.template}`,
		fetchOpts
	);
	const mockBuf = await fetchRaw(source, `${tplBase}/${tplManifest.template.mock}`, fetchOpts);
	const styleBufs: Buffer[] = [];
	for (const style of tplManifest.styles ?? []) {
		styleBufs.push(await fetchRaw(source, `${tplBase}/${style}`, fetchOpts));
	}

	// 4. Fetch the fonts and images, then settle every conflict (prompt,
	// numbered duplicate) before the first write into the project.
	const pending = new Map<string, Buffer>();
	const fontPlans: AssetPlan[] = [];
	for (const [i, font] of (tplManifest.fonts ?? []).entries()) {
		const fontBuf = await fetchRaw(source, `${ref.collection}/assets/${font.src}`, fetchOpts);
		fontPlans.push(
			await planAsset(
				pending,
				'font',
				basename(font.src),
				destFontPaths[i],
				fontBuf,
				options.onConflict
			)
		);
	}
	const imgPlans: AssetPlan[] = [];
	for (const [i, imgFile] of (tplManifest.images ?? []).entries()) {
		const imgBuf = await fetchRaw(
			source,
			`${ref.collection}/assets/images/${imgFile}`,
			fetchOpts
		);
		imgPlans.push(
			await planAsset(pending, 'image', imgFile, destImgPaths[i], imgBuf, options.onConflict)
		);
	}

	for (const plan of [...fontPlans, ...imgPlans]) {
		if (plan.content)
			await resolveWritable(options.projectDir, relative(options.projectDir, plan.path));
	}

	// 5. Copy fonts and images
	const copiedFonts: string[] = [];
	const projectedFonts: TemplateManifestFontEntry[] = [];
	for (const [i, font] of (tplManifest.fonts ?? []).entries()) {
		const plan = fontPlans[i];
		await writeAsset(options.projectDir, plan);
		const projected = { ...font };
		if (plan.path !== destFontPaths[i]) {
			projected.src = font.src.replace(basename(font.src), basename(plan.path));
		}
		projectedFonts.push(projected);
		if (plan.content) copiedFonts.push(basename(plan.path));
	}
	const copiedImages: string[] = [];
	for (const plan of imgPlans) {
		await writeAsset(options.projectDir, plan);
		if (plan.content) copiedImages.push(basename(plan.path));
	}

	// 6. Copy template body files, renamed to match destName so the
	// project's `templates/<destName>/` is internally consistent
	// (folder name = template name = filename stem).
	const destHtmlName = `${destName}.html`;
	const destMockName = `${destName}.json`;
	await safeWriteFile(options.projectDir, join('templates', destName, destHtmlName), htmlBuf);
	await safeWriteFile(options.projectDir, join('templates', destName, destMockName), mockBuf);

	// 7. Copy its style sheets beside it: they apply to this template alone, so
	// the project's tailwind.css is not touched. A sheet alone that is named like
	// the source's HTML is renamed with it; several keep their names, which set
	// the order they apply in.
	const styles = tplManifest.styles ?? [];
	const sourceStyle = `${basename(tplManifest.template.template, '.html')}.css`;
	for (const [i, style] of styles.entries()) {
		const renamed = style === sourceStyle && styles.length === 1;
		const file = renamed ? `${destName}.css` : style;
		await safeWriteFile(options.projectDir, join('templates', destName, file), styleBufs[i]);
	}

	// 8. Merge into poli-page.json
	const projectManifest = await readManifest(options.projectDir);
	projectManifest.templates = projectManifest.templates ?? [];
	projectManifest.fonts = projectManifest.fonts ?? [];

	projectManifest.templates.push({
		...tplManifest.template,
		name: destName,
		template: destHtmlName,
		mock: destMockName,
	});

	for (const font of projectedFonts) {
		const dup = projectManifest.fonts.find(
			(f) =>
				f.family === font.family &&
				f.weight === font.weight &&
				(f.style ?? 'normal') === (font.style ?? 'normal') &&
				f.src === font.src
		);
		if (!dup) {
			projectManifest.fonts.push(font);
		}
	}

	await writeManifest(options.projectDir, projectManifest);

	return { destTemplateName: destName, copiedImages, copiedFonts };
}

export interface StarterFile {
	/** Path relative to the starter folder, POSIX separators. */
	path: string;
	content: Buffer;
}

interface GitTreeResponse {
	tree?: Array<{ path: string; type: string }>;
	truncated?: boolean;
}

// Per-template files the templates repo keeps for `--with-template` imports.
// A project never carries them (the API seeds without them too).
const STARTER_MANIFEST_RE = /^templates\/[^/]+\/manifest\.json$/;
const TEMPLATE_STYLE_RE = /^templates\/[^/]+\/[^/]+\.css$/;

/**
 * Fetch every file of a starter project — a top-level folder of the
 * source repo holding a `poli-page.json` (e.g. `getting-started/`).
 *
 * Raw GitHub URLs cannot list a folder, so the file list comes from the
 * repo's git tree (one GitHub API call, not cached); each file is then
 * fetched like any template file (raw URL, 24h cache). Nothing is
 * written to disk.
 */
export async function fetchStarter(
	starter: string,
	source: TemplateSource = DEFAULT_SOURCE,
	options: FetchOptions = {}
): Promise<StarterFile[]> {
	// A starter is one top-level folder of the source.
	if (!isSafeSegment(starter)) {
		throw new Error(
			`Invalid starter name "${starter}": a starter is a top-level folder of the source (e.g. getting-started).`
		);
	}
	const fetcher = options.fetcher ?? ((url: string) => fetch(url));
	const treeUrl = `${GITHUB_API}/repos/${encodePath(`${source.owner}/${source.repo}`)}/git/trees/main?recursive=1`;
	const response = await fetcher(treeUrl);
	if (!response.ok) {
		throw new Error(`Failed to list ${source.owner}/${source.repo} (HTTP ${response.status}).`);
	}
	const tree = (await response.json()) as GitTreeResponse;
	if (tree.truncated) {
		throw new Error(`The file list of ${source.owner}/${source.repo} is too large to read.`);
	}

	const prefix = `${starter}/`;
	const paths = (tree.tree ?? [])
		.filter((entry) => entry.type === 'blob' && entry.path.startsWith(prefix))
		.map((entry) => entry.path.slice(prefix.length))
		.filter((path) => !STARTER_MANIFEST_RE.test(path));

	if (!paths.includes(MANIFEST_FILENAME)) {
		throw new Error(`Unknown starter "${starter}" in source ${source.owner}/${source.repo}.`);
	}
	// Tree paths become fetch URLs, cache paths and project paths: refuse the
	// whole starter on the first bad one, before fetching any file.
	for (const path of paths) {
		if (!path.split('/').every(isSafeDottedSegment)) {
			throw new Error(
				`Unsafe path ${JSON.stringify(path)} in starter "${starter}" of source ${source.owner}/${source.repo}.`
			);
		}
	}

	const files: StarterFile[] = [];
	for (const path of paths) {
		files.push({ path, content: await fetchRaw(source, `${prefix}${path}`, options) });
	}
	// A template's copy of the starter's own tailwind.css serves an import of that
	// template alone. Here it would override every later edit of tailwind.css.
	const shared = files.find((file) => file.path === 'tailwind.css')?.content;
	return files.filter(
		(file) => !(TEMPLATE_STYLE_RE.test(file.path) && shared?.equals(file.content))
	);
}

// Where an asset goes, and the bytes to write there (null: nothing to write).
interface AssetPlan {
	path: string;
	content: Buffer | null;
}

// `pending` holds the writes planned so far in this import (path → bytes),
// and stands for files on disk: an asset planned for a path another one of the
// import already takes conflicts with it, as if that one were written.
async function planAsset(
	pending: Map<string, Buffer>,
	type: 'font' | 'image',
	filename: string,
	destPath: string,
	sourceContent: Buffer,
	onConflict?: ConflictHandler
): Promise<AssetPlan> {
	const plan = await decideAsset(pending, type, filename, destPath, sourceContent, onConflict);
	if (plan.content) pending.set(plan.path, plan.content);
	return plan;
}

async function decideAsset(
	pending: Map<string, Buffer>,
	type: 'font' | 'image',
	filename: string,
	destPath: string,
	sourceContent: Buffer,
	onConflict?: ConflictHandler
): Promise<AssetPlan> {
	let destContent = pending.get(destPath);
	if (!destContent) {
		try {
			destContent = await readFile(destPath);
		} catch {
			// destination doesn't exist
		}
	}

	if (!destContent) {
		return { path: destPath, content: sourceContent };
	}

	if (sha256(destContent) === sha256(sourceContent)) {
		return { path: destPath, content: null };
	}

	const handler = onConflict ?? defaultSkipHandler;
	const resolution = await handler({
		type,
		filename,
		destPath,
		sourceContent,
		destContent,
	});

	if (resolution === 'overwrite') {
		return { path: destPath, content: sourceContent };
	}
	if (resolution === 'skip') {
		return { path: destPath, content: null };
	}
	// duplicate
	const ext = extname(destPath);
	const stem = destPath.slice(0, destPath.length - ext.length);
	let counter = 2;
	let candidate = `${stem}-${counter}${ext}`;
	while (existsSync(candidate) || pending.has(candidate)) {
		counter++;
		candidate = `${stem}-${counter}${ext}`;
	}
	return {
		path: await resolveInside(dirname(destPath), basename(candidate)),
		content: sourceContent,
	};
}

async function writeAsset(projectDir: string, plan: AssetPlan): Promise<void> {
	if (!plan.content) return;
	await safeWriteFile(projectDir, relative(projectDir, plan.path), plan.content);
}

const defaultSkipHandler: ConflictHandler = async (info) => {
	console.warn(
		`⚠ ${info.type} "${info.filename}" already exists at ${info.destPath} with different content — skipping. Re-run interactively to overwrite.`
	);
	return 'skip';
};

function sha256(buf: Buffer): string {
	return createHash('sha256').update(buf).digest('hex');
}
