import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DraftConflictError, type ApiClient, type PatchFilesBody } from './api-client.js';
import type { CloudContext } from './cloud-context.js';
import { MANIFEST_FILENAME } from './constants.js';
import { forgetBases, readBases, updateBases, type DraftBase } from './draft-bases.js';
import { reconcileDraft, settleConflicts, type Conflict } from './draft-files.js';
import { UsageError } from './exit-codes.js';
import { oneLine } from './output.js';
import {
	IMAGE_EXTENSIONS,
	isAcceptedProjectPath,
	isImageFolderPath,
	isPortableProjectPath,
	projectFileEncoding,
	toProjectFileEntry,
} from './project-files.js';
import { hashContent, syncWithRetry } from './sync-engine.js';

export const IGNORED_DIRECTORY_NAMES = new Set(['node_modules', '.git', 'output', 'dist', '.poli']);

/**
 * `true` when a segment of `relPath` names a directory the sync never
 * enters. The watcher prunes directories with it: `shouldIgnoreProjectPath`
 * is a file check and rejects `templates/`, `partials/` and `assets/`
 * themselves, so it cannot decide which directories to walk.
 */
export function isInIgnoredProjectDirectory(relPath: string): boolean {
	return relPath.split(/[\\/]/).some((segment) => IGNORED_DIRECTORY_NAMES.has(segment));
}

/**
 * OS metadata and the placeholders that keep an empty folder in git (`poli
 * init` creates an empty `assets/images/`).
 */
const JUNK_FILE_NAMES = new Set(['.DS_Store', '.gitkeep', '.keep', 'Thumbs.db', 'desktop.ini']);

/** Files no project means to sync, left out without a warning. */
function isJunkProjectPath(path: string): boolean {
	const name = path.slice(path.lastIndexOf('/') + 1);
	return isInIgnoredProjectDirectory(path) || JUNK_FILE_NAMES.has(name) || path.endsWith('.log');
}

export function shouldIgnoreProjectPath(relPath: string): boolean {
	// Callers pass the raw output of `relative()`, which is
	// backslash-separated on Windows. Normalise here, at the public
	// boundary, so every rule below sees POSIX segments on every host:
	// `templates\\inv\\inv.html` is in the file set, and
	// `templates\\inv\\node_modules\\x.json` is not.
	const normalized = relPath.split(/[\\/]/).join('/');
	return isJunkProjectPath(normalized) || !isAcceptedProjectPath(normalized);
}

/**
 * Absolute paths already named by `warnNotAnImage`: `poli watch` and
 * `poli dev` list the project on every sync, and the user needs to read
 * each one once.
 */
const namedNotImages = new Set<string>();

/**
 * Anywhere else a file outside the set is plainly not a project file, but
 * one in `assets/images/` or `assets/icons/` was likely meant to upload.
 */
function warnNotAnImage(cwd: string, path: string): void {
	const key = join(cwd, path);
	if (namedNotImages.has(key)) return;
	namedNotImages.add(key);
	console.warn(
		`⚠ ${oneLine(path)} is not an image the engine renders (${[...IMAGE_EXTENSIONS].join(', ')}); it is left out of the project files.`
	);
}

/**
 * The API's limits on a project (poli-page/poli-page#1251, the publish
 * route): at most 1000 files; a publish body of at most 5 MiB, which the
 * raw bytes of its files never exceed once encoded; and a bundle holding at
 * most 4 MiB of assets, so one bigger file can never be served back.
 */
export const PROJECT_MAX_FILES = 1000;
export const PROJECT_MAX_TOTAL_BYTES = 5 * 1024 * 1024;
export const PROJECT_FILE_MAX_BYTES = 4 * 1024 * 1024;

/** The only paths of a project that can hold a file of the file set. */
const PROJECT_ROOT_FILES = [MANIFEST_FILENAME, 'tailwind.css'];
const PROJECT_ROOT_DIRECTORIES = ['templates', 'partials', 'assets'];

export interface ProjectFileStat {
	/** Project-relative POSIX path, as sent on the wire. */
	path: string;
	size: number;
}

function mebibytes(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function tooLarge(path: string, size: number): UsageError {
	return new UsageError(
		`${path} is ${mebibytes(size)}; a project file may be at most ${mebibytes(PROJECT_FILE_MAX_BYTES)}. Shrink it or move it out of the project.`
	);
}

function tooManyBytes(path: string): UsageError {
	return new UsageError(
		`The project files add up to more than ${mebibytes(PROJECT_MAX_TOTAL_BYTES)} (at ${path}), the most a publish may carry. Shrink or remove large assets.`
	);
}

async function lstatIfExists(path: string): Promise<Stats | null> {
	try {
		return await lstat(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw err;
	}
}

/**
 * List the project file set (`project-files.ts`) with each file's size,
 * reading no file: only `poli-page.json`, `tailwind.css`, `templates/`,
 * `partials/` and `assets/` are walked, no directory of
 * `IGNORED_DIRECTORY_NAMES` is entered, and symlinks are neither listed nor
 * followed. Throws a `UsageError` naming the file, or the limit, as soon as
 * the set passes one of the API's limits, so a command calls it before any
 * request.
 */
export async function listProjectFiles(cwd: string): Promise<ProjectFileStat[]> {
	const files: ProjectFileStat[] = [];
	let totalBytes = 0;

	function add(path: string, size: number): void {
		if (size > PROJECT_FILE_MAX_BYTES) throw tooLarge(path, size);
		if (files.length === PROJECT_MAX_FILES) {
			throw new UsageError(
				`The project has more than ${PROJECT_MAX_FILES} files, the most a project may hold. Remove some from templates/, partials/ or assets/.`
			);
		}
		totalBytes += size;
		if (totalBytes > PROJECT_MAX_TOTAL_BYTES) throw tooManyBytes(path);
		files.push({ path, size });
	}

	async function walk(dirPath: string): Promise<void> {
		const names = (await readdir(join(cwd, dirPath))).sort();
		for (const name of names) {
			const path = `${dirPath}/${name}`;
			const stats = await lstatIfExists(join(cwd, path));
			if (stats?.isDirectory()) {
				if (!isInIgnoredProjectDirectory(path)) await walk(path);
			} else if (stats?.isFile()) {
				if (!shouldIgnoreProjectPath(path)) add(path, stats.size);
				else if (isImageFolderPath(path) && !isJunkProjectPath(path))
					warnNotAnImage(cwd, path);
			}
		}
	}

	for (const path of PROJECT_ROOT_FILES) {
		const stats = await lstatIfExists(join(cwd, path));
		if (stats?.isFile()) add(path, stats.size);
	}
	for (const path of PROJECT_ROOT_DIRECTORIES) {
		const stats = await lstatIfExists(join(cwd, path));
		if (stats?.isDirectory()) await walk(path);
	}
	return files;
}

// `O_NOFOLLOW` does not exist on Windows.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/**
 * Read one listed file. The open does not follow a symlink and the size is
 * checked again on the open file: either may have changed since the listing.
 * The file may still grow after that check, so at most one byte past the
 * limit is read.
 */
async function readListedFile(cwd: string, file: ProjectFileStat): Promise<Buffer> {
	const handle = await open(join(cwd, file.path), READ_FLAGS);
	try {
		const stats = await handle.stat();
		if (stats.size > PROJECT_FILE_MAX_BYTES) throw tooLarge(file.path, stats.size);
		const chunks: Buffer[] = [];
		for await (const chunk of handle.createReadStream({
			start: 0,
			end: PROJECT_FILE_MAX_BYTES,
			autoClose: false,
		})) {
			chunks.push(chunk as Buffer);
		}
		const buffer = Buffer.concat(chunks);
		if (buffer.length > PROJECT_FILE_MAX_BYTES) {
			// The read stops one byte past the limit, so the file's real size is unknown.
			throw new UsageError(
				`${file.path} is over ${mebibytes(PROJECT_FILE_MAX_BYTES)}, the most a project file may be (it grew while it was read). Shrink it or move it out of the project.`
			);
		}
		return buffer;
	} finally {
		await handle.close();
	}
}

/**
 * Read every file of the project file set (`listProjectFiles`, with its
 * limits) into a `path → content` map. The total is checked again on the
 * bytes read: files may have grown since the listing.
 *
 * Paths are project-relative and POSIX-normalised so the wire format
 * matches the comparisons performed by the API regardless of host OS.
 * Content is already encoded as `projectFileEncoding` says: base64 for
 * assets, utf-8 verbatim for everything else.
 */
export async function readAllProjectFiles(cwd: string): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	let totalBytes = 0;
	for (const file of await listProjectFiles(cwd)) {
		const buffer = await readListedFile(cwd, file);
		totalBytes += buffer.length;
		if (totalBytes > PROJECT_MAX_TOTAL_BYTES) throw tooManyBytes(file.path);
		out.set(
			file.path,
			buffer.toString(projectFileEncoding(file.path) === 'base64' ? 'base64' : 'utf-8')
		);
	}
	return out;
}

/** Local project files the sync may send, with their byte hashes. */
export interface SyncableFiles {
	/** Content as `readAllProjectFiles` encodes it. */
	contents: Map<string, string>;
	/** SHA-256 of each file's bytes. */
	hashes: Map<string, string>;
	/** Files of the set no OS-portable draft path can hold: never sent, never deleted. */
	nonPortable: string[];
}

/** `readAllProjectFiles` split into what the sync may send and what it leaves alone. */
export async function readSyncableFiles(cwd: string): Promise<SyncableFiles> {
	const contents = new Map<string, string>();
	const hashes = new Map<string, string>();
	const nonPortable: string[] = [];
	for (const [path, content] of await readAllProjectFiles(cwd)) {
		if (!isPortableProjectPath(path)) {
			nonPortable.push(path);
			continue;
		}
		contents.set(path, content);
		hashes.set(path, hashContent(toProjectFileEntry(path, content)));
	}
	return { contents, hashes, nonPortable };
}

export interface ProjectSyncOutcome {
	/** `false` when no local file changed since the stored bases. */
	changed: boolean;
	syncedAt?: string;
	/** Project-relative POSIX paths touched by this sync (added + modified + deleted). */
	changedPaths: string[];
}

export interface ProjectSyncerOptions {
	cwd: string;
	client: ApiClient;
	ctx: CloudContext;
	signal?: AbortSignal;
	/** Where the base store lives (`~/.polipage`); tests point it elsewhere. */
	homeDir?: string;
	/**
	 * Called once per file and syncer for a local file whose path no other OS
	 * could write: it is neither sent nor deleted. Defaults to a warning.
	 */
	onNonPortable?: (path: string) => void;
}

/**
 * Local ⇄ cloud-draft synchroniser shared by `poli watch` and `poli dev`.
 *
 * Every file it sends carries a base from the store (`draft-bases.ts`): the
 * server hash it last agreed on, or `null` for a file the draft must not
 * have. The API refuses the whole sync (`409 DRAFT_CONFLICT`) when one base
 * is stale, so another person's change in the draft is never overwritten.
 * A folder with no bases is reconciled with the draft first; nothing is
 * ever sent without them.
 */
export interface ProjectSyncer {
	/**
	 * Start-up: reconcile when the folder has no bases, then one sync of the
	 * files changed since the stored local hashes. Throws `DraftConflictError`
	 * with every conflict found, after syncing the other files.
	 */
	start(): Promise<ProjectSyncOutcome>;
	/**
	 * Send the files changed since the stored local hashes, except paused
	 * ones, then store the answer's hashes. On a conflict, nothing is
	 * written: the conflicting paths are paused, the error rethrown, and the
	 * next sync sends the others.
	 */
	sync(): Promise<ProjectSyncOutcome>;
	/** Paths left out of every sync until resumed, sorted. */
	paused(): string[];
	/** Puts paths back into the sync, once their conflict is resolved. */
	resume(paths: string[]): void;
}

/** Conflicts settled silently in a row before the sync gives up on retrying. */
const MAX_SETTLE_ROUNDS = 3;

function conflictError(conflicts: Conflict[]): DraftConflictError {
	return new DraftConflictError(
		`${conflicts.length} file(s) changed in the cloud draft since the last sync.`,
		undefined,
		{ error: 'DRAFT_CONFLICT', conflicts }
	);
}

function byPath(a: { path: string }, b: { path: string }): number {
	return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export function createProjectSyncer(options: ProjectSyncerOptions): ProjectSyncer {
	const { cwd, client, ctx, homeDir } = options;
	const pausedPaths = new Set<string>();
	const namedNonPortable = new Set<string>();
	const onNonPortable =
		options.onNonPortable ??
		((path: string) =>
			console.warn(
				`⚠ ${oneLine(path)} has a name some systems cannot hold; it is left out of the sync. ` +
					'Rename it to sync it.'
			));

	function pause(conflicts: Conflict[]): void {
		for (const { path } of conflicts) pausedPaths.add(path);
	}

	/** The stored bases; a folder with none is reconciled first, its conflicts paused and returned. */
	async function loadBases(): Promise<{
		bases: Record<string, DraftBase>;
		conflicts: Conflict[];
	}> {
		const stored = await readBases(cwd, ctx.projectId, homeDir);
		if (stored) return { bases: stored, conflicts: [] };
		const conflicts = await reconcileDraft(ctx, cwd, client, homeDir);
		pause(conflicts);
		const bases = await readBases(cwd, ctx.projectId, homeDir);
		// `reconcileDraft` has just written them: gone means another process
		// forgot them meanwhile. Never send without bases.
		if (!bases) throw new Error('The draft bases of this folder could not be recorded.');
		return { bases, conflicts };
	}

	/** One request: what changed since `bases`, minus paused paths. */
	async function syncOnce(
		bases: Record<string, DraftBase>,
		local: SyncableFiles
	): Promise<ProjectSyncOutcome> {
		const body: PatchFilesBody = { added: [], modified: [], deleted: [] };
		const sentHashes = new Map<string, string>();
		for (const [path, hash] of local.hashes) {
			if (pausedPaths.has(path)) continue;
			const base = bases[path];
			if (base && base.local === hash) continue;
			const entry = {
				...toProjectFileEntry(path, local.contents.get(path)!),
				baseSha256: base ? base.server : null,
			};
			(base ? body.modified : body.added).push(entry);
			sentHashes.set(path, hash);
		}
		const nonPortable = new Set(local.nonPortable);
		for (const path of Object.keys(bases).sort()) {
			if (local.hashes.has(path) || nonPortable.has(path) || pausedPaths.has(path)) continue;
			body.deleted.push({ path, baseSha256: bases[path]!.server });
		}
		body.added.sort(byPath);
		body.modified.sort(byPath);

		if (body.added.length === 0 && body.modified.length === 0 && body.deleted.length === 0) {
			return { changed: false, changedPaths: [] };
		}

		const result = await syncWithRetry({
			syncFn: () => client.patchFiles(ctx.session, ctx.orgId, ctx.projectId, body),
			signal: options.signal,
		});

		const deleted = body.deleted.map((d) => (typeof d === 'string' ? d : d.path));
		const answered = new Map(result.files.map((f) => [f.path, f.sha256]));
		if ([...sentHashes.keys()].some((path) => !answered.has(path))) {
			// An API from before the bases answers no hashes: guessing them
			// would turn a later change of someone else into an overwrite.
			// Without bases, the next sync reconciles.
			await forgetBases(cwd, ctx.projectId, homeDir);
		} else {
			const set: Record<string, DraftBase> = {};
			for (const [path, hash] of sentHashes) {
				set[path] = { server: answered.get(path)!, local: hash };
			}
			await updateBases(cwd, ctx.projectId, { set, remove: deleted }, homeDir);
		}

		return {
			changed: true,
			syncedAt: result.syncedAt,
			changedPaths: [...sentHashes.keys(), ...deleted],
		};
	}

	async function sync(): Promise<ProjectSyncOutcome> {
		const loaded = await loadBases();
		let bases = loaded.bases;
		for (let round = 1; ; round++) {
			const local = await readSyncableFiles(cwd);
			for (const path of local.nonPortable) {
				if (namedNonPortable.has(path)) continue;
				namedNonPortable.add(path);
				onNonPortable(path);
			}
			let outcome: ProjectSyncOutcome;
			try {
				outcome = await syncOnce(bases, local);
			} catch (err) {
				if (!(err instanceof DraftConflictError)) throw err;
				const left = await settleConflicts(ctx, cwd, client, err.conflicts, local, homeDir);
				if (left.length > 0 || round === MAX_SETTLE_ROUNDS) {
					const reported = left.length > 0 ? left : err.conflicts;
					pause(reported);
					throw conflictError([...loaded.conflicts, ...reported].sort(byPath));
				}
				// Each conflict was this folder's own change already in the
				// draft (a sync whose answer was lost): send the rest now.
				bases = (await loadBases()).bases;
				continue;
			}
			if (loaded.conflicts.length > 0) throw conflictError(loaded.conflicts);
			return outcome;
		}
	}

	return {
		start: sync,
		sync,
		paused() {
			return [...pausedPaths].sort();
		},
		resume(paths) {
			for (const path of paths) pausedPaths.delete(path);
		},
	};
}
