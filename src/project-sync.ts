import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, DraftConflictError, type ApiClient, type PatchFilesBody } from './api-client.js';
import type { CloudContext } from './cloud-context.js';
import { MANIFEST_FILENAME } from './constants.js';
import {
	forgetBases,
	readBases,
	readPending,
	updateBases,
	type DraftBase,
	type PendingConflict,
} from './draft-bases.js';
import { reconcileDraft, settleConflicts, type Conflict } from './draft-files.js';
import { UsageError } from './exit-codes.js';
import { readProjectGitignore } from './gitignore.js';
import { oneLine } from './output.js';
import {
	decodeUtf8Strict,
	hasCredentialContent,
	IMAGE_EXTENSIONS,
	isAcceptedProjectPath,
	isExtraPath,
	isImageFolderPath,
	isPortableProjectPath,
	MAX_PROJECT_FILE_BYTES,
	projectFileEncoding,
	skipReasonText,
	toProjectFileEntry,
	type SkippedFile,
	type SkipReason,
} from './project-files.js';
import { patchDraft } from './staged-upload.js';
import { hashContent, syncWithRetry } from './sync-engine.js';
import { findUnsyncedReferences, type UnsyncedReference } from './unsynced-references.js';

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
 * Absolute paths already named by `warnNotAnImage`: `poli dev` lists the
 * project on every sync, and the user needs to read each one once.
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
 * The API's cap on a project's files (api-spec §9.1). Its size is bounded
 * by the tier's cap, which the API checks (`PROJECT_TOO_LARGE`).
 */
export const PROJECT_MAX_FILES = 1000;

/** Absolute paths already named by `warnSkipped`, read once per run. */
const namedSkipped = new Set<string>();

function warnSkipped(cwd: string, file: SkippedFile): void {
	const key = `${join(cwd, file.path)}\0${file.reason}`;
	if (namedSkipped.has(key)) return;
	namedSkipped.add(key);
	console.warn(
		`⚠ ${oneLine(file.path)} is not synchronised: ${skipReasonText(file.reason)}. It stays on disk only.`
	);
}

export interface ProjectFileStat {
	/** Project-relative POSIX path, as sent on the wire. */
	path: string;
	size: number;
}

/** The project file set with each file's size, and the files of the set left out. */
export interface ProjectFileList {
	files: ProjectFileStat[];
	skipped: SkippedFile[];
}

async function lstatIfExists(path: string): Promise<Stats | null> {
	try {
		return await lstat(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw err;
	}
}

/** The folders whose files follow the template, partial and asset rules, where a dot folder may hold some. */
const RULED_ROOTS = new Set(['templates', 'partials', 'assets']);

/**
 * Network attempts per sync request of `poli sync` and `poli link`:
 * 1 + 2 + 4 + 8 = 15 s of backoff, then exit 3, so a script or a CI job
 * does not hang on a network that is down.
 */
export const SYNC_MAX_NETWORK_ATTEMPTS = 5;

/**
 * List the project file set (`project-files.ts`) with each file's size,
 * reading no file but `.gitignore`. The whole folder is walked, except the
 * directories of `IGNORED_DIRECTORY_NAMES`, a dot directory outside
 * `templates/`, `partials/` and `assets/` (no file of the set can be in
 * one) and a directory `.gitignore` ignores; symlinks are neither listed
 * nor followed. A file of the set `.gitignore` ignores, or over 10 MiB, is
 * left out with a warning and listed in `skipped`. Throws a `UsageError`
 * past 1000 files, so a command calls it before any request.
 */
export async function listProjectFiles(cwd: string): Promise<ProjectFileList> {
	const ignores = await readProjectGitignore(cwd);
	const files: ProjectFileStat[] = [];
	const skipped: SkippedFile[] = [];

	function skip(file: SkippedFile): void {
		skipped.push(file);
		warnSkipped(cwd, file);
	}

	async function walk(dirPath: string): Promise<void> {
		const names = (await readdir(dirPath === '' ? cwd : join(cwd, dirPath))).sort();
		for (const name of names) {
			const path = dirPath === '' ? name : `${dirPath}/${name}`;
			const stats = await lstatIfExists(join(cwd, path));
			if (stats?.isDirectory()) {
				const outsideSet =
					IGNORED_DIRECTORY_NAMES.has(name) ||
					(name.startsWith('.') && !RULED_ROOTS.has(path.split('/')[0]!));
				if (!outsideSet && !ignores(path, true)) await walk(path);
			} else if (stats?.isFile()) {
				if (shouldIgnoreProjectPath(path)) {
					if (isImageFolderPath(path) && !isJunkProjectPath(path))
						warnNotAnImage(cwd, path);
				} else if (path !== MANIFEST_FILENAME && ignores(path, false)) {
					// The manifest is the project itself: `.gitignore` never leaves it out.
					skip({ path, reason: 'ignored' });
				} else if (stats.size > MAX_PROJECT_FILE_BYTES) {
					skip({ path, reason: 'too-large' });
				} else if (files.length === PROJECT_MAX_FILES) {
					throw new UsageError(
						`The project has more than ${PROJECT_MAX_FILES} files, the most a project may hold. Remove some, or leave them out with .gitignore.`
					);
				} else {
					files.push({ path, size: stats.size });
				}
			}
		}
	}

	await walk('');
	return { files, skipped };
}

// `O_NOFOLLOW` does not exist on Windows.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/**
 * Read one listed file, or `null` when it grew past the per-file cap since
 * the listing. The open does not follow a symlink and the size is checked
 * again on the open file: either may have changed since the listing. The
 * file may still grow after that check, so at most one byte past the cap
 * is read.
 */
async function readListedFile(cwd: string, file: ProjectFileStat): Promise<Buffer | null> {
	const handle = await open(join(cwd, file.path), READ_FLAGS);
	try {
		if ((await handle.stat()).size > MAX_PROJECT_FILE_BYTES) return null;
		const chunks: Buffer[] = [];
		for await (const chunk of handle.createReadStream({
			start: 0,
			end: MAX_PROJECT_FILE_BYTES,
			autoClose: false,
		})) {
			chunks.push(chunk as Buffer);
		}
		const buffer = Buffer.concat(chunks);
		return buffer.length > MAX_PROJECT_FILE_BYTES ? null : buffer;
	} finally {
		await handle.close();
	}
}

/** The project files read: wire content by path, and the files of the set left out. */
export interface ProjectFiles {
	/** Content as `projectFileEncoding` says: base64 for assets, utf-8 verbatim for the rest. */
	contents: Map<string, string>;
	skipped: SkippedFile[];
}

/**
 * The wire content of a listed file's bytes (`null`: it grew past the cap
 * since the listing), or why the file is left out.
 */
function wireContent(
	path: string,
	bytes: Buffer | null
): { content: string } | { reason: SkipReason } {
	if (bytes === null) return { reason: 'too-large' };
	if (projectFileEncoding(path) === 'base64') return { content: bytes.toString('base64') };
	const text = isExtraPath(path) ? decodeUtf8Strict(bytes) : bytes.toString('utf-8');
	if (text === null) return { reason: 'not-utf8' };
	return hasCredentialContent(path, text) ? { reason: 'credential' } : { content: text };
}

/**
 * Read every file of the project file set (`listProjectFiles`, with its
 * limits). A file that grew past 10 MiB since the listing, an `extra` file
 * that is not UTF-8 and a JSON file holding a cloud credential join
 * `skipped`, with a warning.
 *
 * Paths are project-relative and POSIX-normalised so the wire format
 * matches the comparisons performed by the API regardless of host OS.
 */
export async function readAllProjectFiles(cwd: string): Promise<ProjectFiles> {
	const { files, skipped } = await listProjectFiles(cwd);
	const contents = new Map<string, string>();
	for (const file of files) {
		const bytes = await readListedFile(cwd, file);
		const read = wireContent(file.path, bytes);
		if ('reason' in read) {
			skipped.push({ path: file.path, reason: read.reason });
			warnSkipped(cwd, { path: file.path, reason: read.reason });
			continue;
		}
		contents.set(file.path, read.content);
	}
	return { contents, skipped };
}

/** Local project files the sync may send, with their byte hashes. */
export interface SyncableFiles {
	/** Content as `readAllProjectFiles` encodes it. */
	contents: Map<string, string>;
	/** SHA-256 of each file's bytes. */
	hashes: Map<string, string>;
	/** Files of the set no OS-portable draft path can hold: never sent, never deleted. */
	nonPortable: string[];
	/** Files of the set the cloud does not take (ADR-020): never sent, so the draft drops them. */
	skipped: SkippedFile[];
}

/** `readAllProjectFiles` split into what the sync may send and what it leaves alone. */
export async function readSyncableFiles(cwd: string): Promise<SyncableFiles> {
	const contents = new Map<string, string>();
	const hashes = new Map<string, string>();
	const nonPortable: string[] = [];
	const project = await readAllProjectFiles(cwd);
	for (const [path, content] of project.contents) {
		if (!isPortableProjectPath(path)) {
			nonPortable.push(path);
			continue;
		}
		contents.set(path, content);
		hashes.set(path, hashContent(toProjectFileEntry(path, content)));
	}
	return { contents, hashes, nonPortable, skipped: project.skipped };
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
	/**
	 * Network failures one sync request may meet before the sync gives up
	 * (`syncWithRetry`'s `maxNetworkAttempts`). Absent: it retries until it
	 * gets through or `signal` aborts.
	 */
	maxNetworkAttempts?: number;
	/** Where the base store lives (`~/.polipage`); tests point it elsewhere. */
	homeDir?: string;
	/**
	 * Called once per file and syncer for a local file whose path no other OS
	 * could write: it is neither sent nor deleted. Defaults to a warning.
	 */
	onNonPortable?: (path: string) => void;
	/**
	 * Called once per template and syncer whose html file was deleted here
	 * while its mock is still on disk: the deletion waits for the mock (the
	 * draft deletes both together). Defaults to a warning.
	 */
	onHeldBack?: (path: string, mock: string) => void;
}

/**
 * Local ⇄ cloud-draft synchroniser of `poli dev` (with or without the preview).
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
	 * files changed since the stored local hashes. Same contract as `sync()`.
	 */
	start(): Promise<ProjectSyncOutcome>;
	/**
	 * Send the files changed since the stored local hashes, except the
	 * paths of unresolved conflicts, then store the answer's hashes. A
	 * refused sync writes nothing: its conflicts become pending (stored,
	 * paused) and a `SyncConflictError` is thrown. While the folder has
	 * pending conflicts, from this process or an earlier one, every sync
	 * sends the other files and then throws `SyncConflictError` listing them,
	 * with what it sent in `outcome`.
	 */
	sync(): Promise<ProjectSyncOutcome>;
	/** Paths of the pending conflicts as of the last sync, sorted: left out until resolved. */
	paused(): string[];
	/**
	 * As of the last sync: the files of the set it left out (ADR-020), and
	 * the references of templates or the manifest to any of them, which the
	 * commands report as an error.
	 */
	notSynchronised(): NotSynchronised;
	/**
	 * Puts paths back into the sync once `resolveConflicts` has resolved
	 * them; a path still pending in the store is paused again by the next sync.
	 */
	resume(paths: string[]): void;
}

/** The files a sync left out, and the references to them. */
export interface NotSynchronised {
	skipped: SkippedFile[];
	references: UnsyncedReference[];
}

/** Conflicts settled silently in a row before the sync gives up on retrying. */
const MAX_SETTLE_ROUNDS = 3;

/**
 * A sync that still has unresolved conflicts. Thrown in two cases, so none
 * goes unreported:
 *
 * - the API refused the sync for conflicts it had not reported before:
 *   nothing was sent (`outcome.changed` is `false`), and the conflicts are
 *   now pending and paused, so the next sync sends every other change;
 * - the folder already had pending conflicts: their paths were left out
 *   and every other change was sent (`outcome`).
 */
export class SyncConflictError extends DraftConflictError {
	/** With `localSha256` (and `reconciled`), which the API's list does not carry. */
	override readonly conflicts: Conflict[];

	constructor(
		conflicts: Conflict[],
		readonly outcome: ProjectSyncOutcome
	) {
		super(
			`${conflicts.length} file(s) changed in the cloud draft since the last sync.`,
			undefined,
			{ error: 'DRAFT_CONFLICT', conflicts }
		);
		this.conflicts = conflicts;
	}
}

/** `path` as one shell word: quoted when the shell would split or expand it. */
function shellWord(path: string): string {
	return /^[\w./@+-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

/**
 * Conflicts nobody can answer here (no terminal): the paths, and the
 * `poli sync` commands that settle them either way, with `--` before the
 * paths so none is ever read as a flag. Exit code 7.
 */
export class UnresolvedConflictsError extends DraftConflictError {
	constructor(conflicts: Conflict[]) {
		// Server-supplied paths: one line each, no control character.
		const paths = conflicts.map((c) => oneLine(c.path));
		const words = paths.map(shellWord).join(' ');
		// A reconciliation cannot tell which side changed a file.
		const header = conflicts.some((c) => c.reconciled)
			? `${paths.length} file(s) differ from the cloud draft:`
			: `${paths.length} file(s) changed both here and in the cloud draft since the last sync:`;
		super(
			[
				header,
				...conflicts.map((c, i) =>
					isNotHere(c)
						? `  ${paths[i]} (not in this folder: keep-mine deletes it from the draft)`
						: `  ${paths[i]}`
				),
				'Keep your version:',
				`  poli sync --keep-mine -- ${words}`,
				"Or take the cloud's:",
				`  poli sync --take-theirs -- ${words}`,
			].join('\n'),
			undefined,
			{ error: 'DRAFT_CONFLICT', conflicts }
		);
	}
}

function byPath(a: { path: string }, b: { path: string }): number {
	return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * A conflict on a file the draft has and this folder does not: keeping
 * "mine" deletes it from the draft.
 */
export function isNotHere(conflict: Conflict): boolean {
	return conflict.localSha256 === null && conflict.remoteSha256 !== null;
}

/** Pending conflicts as reported, each with the local file's hash now (`null`: not here). */
function asConflicts(pending: PendingConflict[], local: SyncableFiles): Conflict[] {
	return pending
		.map(({ path, remoteSha256, reconciled }) => ({
			path,
			remoteSha256,
			localSha256: local.hashes.get(path) ?? null,
			...(reconciled ? { reconciled } : {}),
		}))
		.sort(byPath);
}

/** `templates/{slug}/{slug}.html`: the API deletes `{slug}.json` with it. */
const TEMPLATE_HTML_RE = /^templates\/([^/]+)\/([^/]+)\.html$/;

function mockOfTemplate(path: string): string | null {
	const match = TEMPLATE_HTML_RE.exec(path);
	return match && match[1] === match[2] ? `templates/${match[1]}/${match[1]}.json` : null;
}

export function createProjectSyncer(options: ProjectSyncerOptions): ProjectSyncer {
	const { cwd, client, ctx, homeDir } = options;
	let pausedPaths = new Set<string>();
	let notSynchronised: NotSynchronised = { skipped: [], references: [] };
	const namedNonPortable = new Set<string>();
	const namedHeldBack = new Set<string>();
	const onHeldBack =
		options.onHeldBack ??
		((path: string, mock: string) =>
			console.warn(
				`⚠ ${oneLine(path)} stays in the draft while ${oneLine(mock)} exists; ` +
					'delete both to remove the template.'
			));
	const onNonPortable =
		options.onNonPortable ??
		((path: string) =>
			console.warn(
				`⚠ ${oneLine(path)} has a name some systems cannot hold; it is left out of the sync. ` +
					'Rename it to sync it.'
			));

	/**
	 * The stored bases and pending conflicts; a folder with none is
	 * reconciled first. Pending paths are paused.
	 */
	async function loadBases(): Promise<{
		bases: Record<string, DraftBase>;
		pending: PendingConflict[];
	}> {
		let bases = await readBases(cwd, ctx.projectId, homeDir);
		if (!bases) {
			await reconcileDraft(ctx, cwd, client, homeDir);
			bases = await readBases(cwd, ctx.projectId, homeDir);
			// `reconcileDraft` has just written them: gone means another process
			// forgot them meanwhile. Never send without bases.
			if (!bases) throw new Error('The draft bases of this folder could not be recorded.');
		} else {
			await refreshPending();
		}
		const pending = (await readPending(cwd, ctx.projectId, homeDir)) ?? [];
		pausedPaths = new Set(pending.map((p) => p.path));
		return { bases, pending };
	}

	/**
	 * A pending path is never sent, so no 409 tells how it stands now: list
	 * the draft (once, only when there are pending conflicts), settle the
	 * ones that no longer are (same bytes, same manifest, gone on both
	 * sides), and store the draft's current hash for the others, so the
	 * conflict reported is the one a resolution will meet.
	 */
	async function refreshPending(): Promise<void> {
		const stored = (await readPending(cwd, ctx.projectId, homeDir)) ?? [];
		if (stored.length === 0) return;
		const listing = await client.listDraftFiles(ctx.session, ctx.orgId, ctx.projectId);
		const remote = new Map(listing.map((f) => [f.path, f.sha256]));
		const current = stored.map((p) => ({ ...p, remoteSha256: remote.get(p.path) ?? null }));
		const local = await readSyncableFiles(cwd);
		const left = new Set(
			(await settleConflicts(ctx, cwd, client, current, local, homeDir)).map((c) => c.path)
		);
		const moved = current.filter(
			(p, i) => left.has(p.path) && p.remoteSha256 !== stored[i]!.remoteSha256
		);
		if (moved.length > 0) {
			await updateBases(cwd, ctx.projectId, { addPending: moved }, homeDir);
		}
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
		const deletions = new Map<string, string | null>();
		for (const path of Object.keys(bases)) {
			if (local.hashes.has(path) || nonPortable.has(path) || pausedPaths.has(path)) continue;
			deletions.set(path, bases[path]!.server);
		}
		// Deleting a template deletes its mock in the draft too, so the pair
		// goes together: the mock with its own base (a mock someone else
		// changed is a conflict, not a silent loss), or `null` when this
		// folder never had one (a no-op on a draft without it). The
		// template's deletion waits while its mock is still on disk (deleting
		// it would drop the mock from the draft, only for the next sync to
		// upload it again) or paused.
		for (const path of [...deletions.keys()]) {
			const mock = mockOfTemplate(path);
			if (!mock || deletions.has(mock)) continue;
			if (local.hashes.has(mock) || nonPortable.has(mock)) {
				deletions.delete(path);
				if (!namedHeldBack.has(path)) {
					namedHeldBack.add(path);
					onHeldBack(path, mock);
				}
				continue;
			}
			if (pausedPaths.has(mock)) {
				// Reported as a conflict already.
				deletions.delete(path);
				continue;
			}
			deletions.set(mock, null);
		}
		body.deleted = [...deletions]
			.map(([path, baseSha256]) => ({ path, baseSha256 }))
			.sort(byPath);
		body.added.sort(byPath);
		body.modified.sort(byPath);

		if (body.added.length === 0 && body.modified.length === 0 && body.deleted.length === 0) {
			return { changed: false, changedPaths: [] };
		}

		const result = await syncWithRetry({
			syncFn: () =>
				patchDraft(
					(files) =>
						client.prepareDraftUpload(ctx.session, ctx.orgId, ctx.projectId, files),
					(staged) => client.patchFiles(ctx.session, ctx.orgId, ctx.projectId, staged),
					body
				),
			signal: options.signal,
			maxNetworkAttempts: options.maxNetworkAttempts,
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
		let { bases, pending } = await loadBases();
		for (let round = 1; ; round++) {
			const local = await readSyncableFiles(cwd);
			notSynchronised = {
				skipped: local.skipped,
				references: await findUnsyncedReferences(cwd, local),
			};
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
				if (left.length > 0) {
					const added = left.map(({ path, remoteSha256 }) => ({
						path,
						remoteSha256,
						localSha256: local.hashes.get(path) ?? null,
					}));
					await updateBases(cwd, ctx.projectId, { addPending: added }, homeDir);
					for (const { path } of left) pausedPaths.add(path);
					const reported = new Map(
						[...asConflicts(pending, local), ...added].map((c) => [c.path, c])
					);
					throw new SyncConflictError([...reported.values()].sort(byPath), {
						changed: false,
						changedPaths: [],
					});
				}
				if (round === MAX_SETTLE_ROUNDS) {
					// Each conflict settled (the draft held this folder's own
					// bytes), yet the draft kept moving: not a conflict to ask about.
					throw new ApiError(
						'DRAFT_BUSY',
						409,
						'The cloud draft kept changing during the sync. Try again.'
					);
				}
				// Each conflict was this folder's own change already in the
				// draft (a sync whose answer was lost): send the rest now.
				({ bases, pending } = await loadBases());
				continue;
			}
			if (pending.length > 0) {
				throw new SyncConflictError(asConflicts(pending, local), outcome);
			}
			return outcome;
		}
	}

	return {
		start: sync,
		sync,
		paused() {
			return [...pausedPaths].sort();
		},
		notSynchronised() {
			return notSynchronised;
		},
		resume(paths) {
			for (const path of paths) pausedPaths.delete(path);
		},
	};
}
