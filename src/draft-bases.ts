import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { getCredentialsDir, writePrivateFile } from './credentials.js';
import { DRAFT_BASES_FILENAME } from './constants.js';

/**
 * What a folder last agreed on with the cloud draft, per file: `server` is
 * the hash the draft had, `local` the hash the local file had at that time.
 * Both are SHA-256 of the file's bytes, in hex.
 */
export interface DraftBase {
	server: string;
	local: string;
}

interface FolderEntry {
	projectId: string;
	files: Record<string, DraftBase>;
}

type Folders = Record<string, FolderEntry>;

const STORE_VERSION = 1;
const HASH_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseFiles(raw: unknown): Record<string, DraftBase> | null {
	if (!isRecord(raw)) return null;
	const files: Record<string, DraftBase> = Object.create(null);
	for (const path of Object.keys(raw)) {
		const base = raw[path];
		if (
			!isRecord(base) ||
			typeof base.server !== 'string' ||
			typeof base.local !== 'string' ||
			!HASH_RE.test(base.server) ||
			!HASH_RE.test(base.local)
		) {
			return null;
		}
		files[path] = { server: base.server, local: base.local };
	}
	return files;
}

/** A malformed file, version or entry is treated as absent: the next write replaces it. */
async function readFolders(homeDir?: string): Promise<Folders> {
	const folders: Folders = Object.create(null);
	let content: string;
	try {
		content = await readFile(join(getCredentialsDir(homeDir), DRAFT_BASES_FILENAME), 'utf-8');
	} catch {
		return folders;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return folders;
	}
	if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !isRecord(parsed.folders)) {
		return folders;
	}
	for (const folder of Object.keys(parsed.folders)) {
		const entry = parsed.folders[folder];
		if (!isRecord(entry) || typeof entry.projectId !== 'string' || !UUID_RE.test(entry.projectId)) {
			continue;
		}
		const files = parseFiles(entry.files);
		if (files) folders[folder] = { projectId: entry.projectId, files };
	}
	return folders;
}

async function writeFolders(folders: Folders, homeDir?: string): Promise<void> {
	const out: Record<string, unknown> = {};
	for (const folder of Object.keys(folders)) {
		Object.defineProperty(out, folder, {
			value: folders[folder],
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	await writePrivateFile(
		DRAFT_BASES_FILENAME,
		JSON.stringify({ version: STORE_VERSION, folders: out }, null, '\t') + '\n',
		homeDir
	);
}

function copyFiles(files: Record<string, DraftBase>): Record<string, DraftBase> {
	const copy: Record<string, DraftBase> = Object.create(null);
	for (const path of Object.keys(files)) {
		const { server, local } = files[path]!;
		copy[path] = { server, local };
	}
	return copy;
}

/** The bases recorded for this folder and project, or `null` when there are none. */
export async function readBases(
	dir: string,
	projectId: string,
	homeDir?: string
): Promise<Record<string, DraftBase> | null> {
	const folders = await readFolders(homeDir);
	const entry = folders[await realpath(dir)];
	if (!entry || entry.projectId !== projectId) return null;
	return copyFiles(entry.files);
}

/** Records the bases of a folder, replacing any entry it had, whichever project. */
export async function writeBases(
	dir: string,
	projectId: string,
	files: Record<string, DraftBase>,
	homeDir?: string
): Promise<void> {
	const folders = await readFolders(homeDir);
	folders[await realpath(dir)] = { projectId, files: copyFiles(files) };
	await writeFolders(folders, homeDir);
}

/**
 * Sets and removes bases of an existing entry of the same project. Returns
 * `false` and writes nothing when the folder has none: a fresh folder is
 * recorded with `writeBases` once it has been reconciled.
 */
export async function updateBases(
	dir: string,
	projectId: string,
	changes: { set?: Record<string, DraftBase>; remove?: string[] },
	homeDir?: string
): Promise<boolean> {
	const folders = await readFolders(homeDir);
	const folder = await realpath(dir);
	const entry = folders[folder];
	if (!entry || entry.projectId !== projectId) return false;
	const files = copyFiles(entry.files);
	for (const path of changes.remove ?? []) delete files[path];
	const set = changes.set ?? {};
	for (const path of Object.keys(set)) {
		const { server, local } = set[path]!;
		files[path] = { server, local };
	}
	folders[folder] = { projectId, files };
	await writeFolders(folders, homeDir);
	return true;
}

/** Drops the folder's entry; with `projectId`, only when it is that project's. */
export async function forgetBases(
	dir: string,
	projectId?: string,
	homeDir?: string
): Promise<void> {
	const folders = await readFolders(homeDir);
	const folder = await realpath(dir);
	const entry = folders[folder];
	if (!entry) return;
	if (projectId !== undefined && entry.projectId !== projectId) return;
	delete folders[folder];
	await writeFolders(folders, homeDir);
}

function pick(source: unknown, keys: string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (!isRecord(source)) return out;
	for (const key of keys) {
		if (source[key] !== undefined) out[key] = source[key];
	}
	return out;
}

/**
 * The part of a manifest the API stores: what two manifests must share to
 * be the same draft. `cloud`, client-only keys and formatting are left out.
 */
export function manifestProjection(manifest: unknown): unknown {
	const m = isRecord(manifest) ? manifest : {};
	const projection: Record<string, unknown> = {
		project: pick(m.project, ['name']),
	};

	const engine = isRecord(m.engine) ? m.engine : {};
	const paginationOptions = pick(engine.paginationOptions, [
		'orphanThreshold',
		'cssRenderingPrecision',
	]);
	if (Object.keys(paginationOptions).length > 0) projection.engine = { paginationOptions };

	if (Array.isArray(m.fonts)) {
		projection.fonts = m.fonts.map((font) => ({
			...pick(font, ['family', 'src', 'weight']),
			style: (isRecord(font) ? font.style : undefined) ?? 'normal',
		}));
	}
	if (Array.isArray(m.templates)) {
		projection.templates = m.templates.map((template) =>
			pick(template, ['name', 'template', 'mock', 'format', 'orientation'])
		);
	}
	return projection;
}

function sameJson(a: unknown, b: unknown): boolean {
	if (Array.isArray(a) || Array.isArray(b)) {
		return (
			Array.isArray(a) &&
			Array.isArray(b) &&
			a.length === b.length &&
			a.every((item, i) => sameJson(item, b[i]))
		);
	}
	if (isRecord(a) && isRecord(b)) {
		const keys = Object.keys(a);
		return (
			keys.length === Object.keys(b).length &&
			keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
		);
	}
	return a === b;
}

/** Same stored manifest, whatever the formatting, key order, `cloud` or client-only keys. Invalid JSON is never equal. */
export function manifestsEquivalent(a: string, b: string): boolean {
	let left: unknown;
	let right: unknown;
	try {
		left = JSON.parse(a);
		right = JSON.parse(b);
	} catch {
		return false;
	}
	return sameJson(manifestProjection(left), manifestProjection(right));
}
