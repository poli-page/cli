import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { MANIFEST_FILENAME } from './constants.js';
import { oneLine } from './output.js';
import { isGitignored, readProjectGitignore } from './gitignore.js';
import {
	isPortableProjectPath,
	skipReasonText,
	type SkippedFile,
	type SkipReason,
} from './project-files.js';
import { UsageError } from './exit-codes.js';

/** A file a template or the manifest names that the cloud will not have. */
export interface UnsyncedReference {
	/** The file left out, project-relative. */
	path: string;
	reason: SkipReason;
	/** The template, partial or `poli-page.json` that names it. */
	from: string;
}

const ATTR_VALUE = String.raw`\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))`;
/** `poli-asset` on an `<img>`: the engine inlines it from `assets/`. */
const POLI_ASSET_RE = new RegExp(String.raw`<img\b[^>]*?\spoli-asset${ATTR_VALUE}`, 'gi');
const POLI_ICON_RE = /<poli-icon\b([^>]*)>/gi;
const ATTR_RE = new RegExp(String.raw`([\w:-]+)${ATTR_VALUE}`, 'g');

function attrValue(m: RegExpExecArray, first: number): string {
	return m[first] ?? m[first + 1] ?? m[first + 2] ?? '';
}

/**
 * The project paths `html` names through the engine's own resolution: an
 * `<img poli-asset>` under `assets/`, and a custom `<poli-icon library name>`
 * at `assets/icons/{library}/{name}.svg`. A value with an interpolation is
 * only known at render time and is skipped.
 */
function htmlReferences(html: string): string[] {
	const out: string[] = [];
	for (const m of html.matchAll(POLI_ASSET_RE)) out.push(`assets/${attrValue(m, 1)}`);
	for (const tag of html.matchAll(POLI_ICON_RE)) {
		const attrs = new Map<string, string>();
		for (const a of tag[1]!.matchAll(ATTR_RE)) {
			const name = a[1]!.toLowerCase();
			if (!attrs.has(name)) attrs.set(name, attrValue(a, 2));
		}
		const library = attrs.get('library');
		const name = attrs.get('name');
		if (library && name !== undefined) out.push(`assets/icons/${library}/${name}.svg`);
	}
	return out.filter((path) => !path.includes('{{'));
}

/** The font files `poli-page.json` names: `fonts[].src`, as given or under `assets/`. */
function manifestReferences(text: string): string[][] {
	let manifest: unknown;
	try {
		manifest = JSON.parse(text);
	} catch {
		return [];
	}
	const fonts = (manifest as { fonts?: unknown } | null)?.fonts;
	if (!Array.isArray(fonts)) return [];
	return fonts
		.map((font) => (font as { src?: unknown } | null)?.src)
		.filter((src): src is string => typeof src === 'string')
		.map((src) => [src, `assets/${src}`]);
}

/**
 * The references of the templates, the partials and the manifest to a file
 * the cloud will not have (ADR-020 §3): one of `project.skipped`, or a file
 * on disk that `.gitignore` ignores (an ignored folder is not walked, so its
 * files are in no list). The local render would find such a file and the
 * cloud render would not, so the commands fail on it.
 */
export async function findUnsyncedReferences(
	cwd: string,
	project: { contents: ReadonlyMap<string, string>; skipped: readonly SkippedFile[] }
): Promise<UnsyncedReference[]> {
	const skipped = new Map(project.skipped.map((f) => [f.path, f.reason]));
	const ignores = await readProjectGitignore(cwd);
	const out: UnsyncedReference[] = [];
	for (const [from, content] of project.contents) {
		const isMarkup =
			from.endsWith('.html') &&
			(from.startsWith('templates/') || from.startsWith('partials/'));
		const candidates = isMarkup
			? htmlReferences(content).map((path) => [path])
			: from === MANIFEST_FILENAME
				? manifestReferences(content)
				: [];
		for (const paths of candidates) {
			const ok = paths.filter(isPortableProjectPath);
			if (ok.some((path) => project.contents.has(path))) continue;
			const found = ok.find((path) => skipped.has(path));
			if (found) {
				out.push({ path: found, reason: skipped.get(found)!, from });
				continue;
			}
			for (const path of ok) {
				if (isGitignored(ignores, path) && (await isFile(join(cwd, path)))) {
					out.push({ path, reason: 'ignored', from });
					break;
				}
			}
		}
	}
	return out;
}

async function isFile(path: string): Promise<boolean> {
	return (await lstat(path).catch(() => null))?.isFile() ?? false;
}

/** References to files left out: the command fails, listing each with where it is named. */
export class UnsyncedReferenceError extends UsageError {
	constructor(readonly references: UnsyncedReference[]) {
		super(
			[
				'These files are referenced but not synchronised, so the cloud render would not find them:',
				...references.map(
					(r) =>
						`  ${oneLine(r.path)} (named in ${oneLine(r.from)}): ${skipReasonText(r.reason)}`
				),
				'Shrink or rename the file, or change the reference.',
			].join('\n')
		);
	}
}
