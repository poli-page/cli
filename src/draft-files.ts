import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ApiClient, DraftConflict, DraftFile } from './api-client.js';
import type { CloudContext } from './cloud-context.js';
import { MANIFEST_FILENAME } from './constants.js';
import {
	manifestsEquivalent,
	readPending,
	updateBases,
	writeBases,
	type DraftBase,
	type PendingConflict,
} from './draft-bases.js';
import { ExitCode } from './exit-codes.js';
import { oneLine } from './output.js';
import {
	isAcceptedProjectPath,
	isPortableProjectPath,
	projectFileEncoding,
} from './project-files.js';
import { readSyncableFiles, type SyncableFiles } from './project-sync.js';
import { resolveInside, resolveWritable, safeWriteFile } from './security/paths.js';
import { hashContent } from './sync-engine.js';

/** A draft file that could not be downloaded as listed. Names the path, never the URL. */
export class DownloadError extends Error {
	readonly exitCode = ExitCode.NETWORK_OR_API_ERROR;
}

/** A draft listing the CLI refuses to write: an unsafe path, or over the clone caps. */
export class DraftListingError extends Error {
	readonly exitCode = ExitCode.NETWORK_OR_API_ERROR;
}

/** The API's cap on the files of one project. */
export const MAX_CLONE_FILES = 1000;

/**
 * Per file, request and body together. A file is at most 10 MiB: 120 s lets
 * it through at about 700 kbit/s, and still ends a stalled transfer well
 * before the listing's URLs (valid at least 15 minutes) expire.
 */
const DOWNLOAD_TIMEOUT_MS = 120_000;

export function sha256Hex(bytes: Uint8Array | string): string {
	return createHash('sha256').update(bytes).digest('hex');
}

function quote(path: string): string {
	return JSON.stringify(oneLine(path));
}

function downloadError(path: string, reason: string): DownloadError {
	return new DownloadError(`Could not download ${quote(path)}: ${reason}.`);
}

/** Where a download's verified chunks go, in order. */
type Sink = (chunk: Uint8Array) => Promise<void> | void;

/**
 * Fetches `url` into `sink`, checking the size and SHA-256 against the
 * listing as the bytes arrive: at most `file.size` bytes are read. `false`
 * on a `403` (the presigned URL expired), before any byte reached `sink`.
 */
async function fetchVerified(
	file: DraftFile,
	url: string,
	fetchFn: typeof fetch,
	sink: Sink
): Promise<boolean> {
	let response: Response;
	try {
		// Presigned: the URL is the credential, so no Authorization header,
		// and no redirect that could take the request elsewhere.
		response = await fetchFn(url, {
			redirect: 'error',
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		});
	} catch {
		// The error may quote the URL: never pass it on.
		throw downloadError(file.path, 'the request failed');
	}
	if (response.status === 403) {
		await response.body?.cancel().catch(() => {});
		return false;
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw downloadError(file.path, `the storage answered HTTP ${response.status}`);
	}

	const hash = createHash('sha256');
	let total = 0;
	if (response.body) {
		const reader = response.body.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > file.size) {
					await reader.cancel().catch(() => {});
					throw downloadError(file.path, 'it is larger than listed');
				}
				hash.update(value);
				await sink(value);
			}
		} catch (err) {
			if (err instanceof DownloadError) throw err;
			await reader.cancel().catch(() => {});
			throw downloadError(file.path, 'the transfer failed');
		}
	}
	if (total !== file.size) throw downloadError(file.path, 'it is smaller than listed');
	if (hash.digest('hex') !== file.sha256) {
		throw downloadError(file.path, 'its content does not match the listed hash');
	}
	return true;
}

/**
 * Downloads one listed file into `sink`, verified against the listing
 * (`fetchVerified`). A `403` (the presigned URL expired) lists the draft
 * again once and retries with the new URL; the bytes must still match the
 * original listing, so a file changed in the meantime fails rather than
 * mixing two states of the draft. `sink` must take the bytes afresh on the
 * retry: nothing reached it before a `403`.
 */
async function downloadVerified(
	file: DraftFile,
	relist: () => Promise<DraftFile[]>,
	fetchFn: typeof fetch,
	sink: Sink
): Promise<void> {
	if (await fetchVerified(file, file.url, fetchFn, sink)) return;

	let fresh: DraftFile | undefined;
	try {
		fresh = (await relist()).find((f) => f.path === file.path);
	} catch {
		throw downloadError(
			file.path,
			'access was refused and the draft could not be listed again'
		);
	}
	if (!fresh) throw downloadError(file.path, 'it is no longer in the draft');
	if (fresh.sha256 !== file.sha256 || fresh.size !== file.size) {
		throw downloadError(file.path, 'it changed in the cloud during the download; try again');
	}
	if (!(await fetchVerified(file, fresh.url, fetchFn, sink))) {
		throw downloadError(file.path, 'access was refused');
	}
}

/** Downloads one listed file into memory, verified (`downloadVerified`): for the small files the sync compares. */
export async function downloadDraftFile(
	file: DraftFile,
	relist: () => Promise<DraftFile[]>,
	fetchFn: typeof fetch = fetch
): Promise<Buffer> {
	const chunks: Uint8Array[] = [];
	await downloadVerified(file, relist, fetchFn, (chunk) => {
		chunks.push(chunk);
	});
	return Buffer.concat(chunks);
}

/**
 * Streams one listed file to `target`, verified (`downloadVerified`), and
 * returns the hash the sync will see for it (`localHashOf`), computed on the
 * way: the file is never held in memory. The bytes go to a temporary file
 * beside `target`, moved into place only once they match the listing, and
 * removed on any failure.
 */
export async function downloadDraftFileTo(
	file: DraftFile,
	target: string,
	relist: () => Promise<DraftFile[]>,
	fetchFn: typeof fetch = fetch
): Promise<string> {
	const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
	const handle = await open(temp, 'wx');
	// A text file is read as UTF-8: bytes that are not valid UTF-8 hash as their replacement.
	const text = projectFileEncoding(file.path) === 'utf8' ? createHash('sha256') : null;
	const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
	try {
		await downloadVerified(file, relist, fetchFn, async (chunk) => {
			text?.update(Buffer.from(decoder.decode(chunk, { stream: true })));
			await handle.writeFile(chunk); // writes the whole chunk, at the current position
		});
		text?.update(Buffer.from(decoder.decode()));
		await handle.close();
		await rename(temp, target);
	} catch (err) {
		await handle.close().catch(() => {});
		await rm(temp, { force: true });
		throw err;
	}
	return text ? text.digest('hex') : file.sha256;
}

/**
 * Throws unless every listed path is one the CLI may write on any OS, and
 * the listing fits the clone caps. Checked as a whole before any download:
 * the paths come from the server and are untrusted.
 */
export function checkDraftListing(files: DraftFile[]): void {
	if (files.length > MAX_CLONE_FILES) {
		throw new DraftListingError(
			`The draft lists ${files.length} files, over the limit of ${MAX_CLONE_FILES}.`
		);
	}

	const seen = new Set<string>();
	const folders = new Set<string>();
	for (const { path } of files) {
		// What a sync may send, a clone may write: `resolveWritable` keeps each write inside the folder.
		if (!isAcceptedProjectPath(path) || !isPortableProjectPath(path)) {
			throw new DraftListingError(
				`The draft has a file this CLI will not write: ${quote(path)}. Rename it in the editor, then clone again.`
			);
		}
		// Two paths one file system may treat as one (case, Unicode form).
		const key = path.normalize('NFC').toLowerCase();
		if (seen.has(key)) {
			throw new DraftListingError(
				`The draft lists ${quote(path)} more than once, or with another letter case.`
			);
		}
		seen.add(key);
		const segments = key.split('/');
		for (let i = 1; i < segments.length; i++) folders.add(segments.slice(0, i).join('/'));
	}
	for (const { path } of files) {
		if (folders.has(path.normalize('NFC').toLowerCase())) {
			throw new DraftListingError(
				`The draft lists ${quote(path)} both as a file and as a folder.`
			);
		}
	}
}

/** How many downloads run at once. */
const DOWNLOAD_CONCURRENCY = 6;

/**
 * Streams every listed file to disk (`downloadDraftFileTo`), at the path
 * `target` gives, `DOWNLOAD_CONCURRENCY` at a time; the first failure stops
 * the others at their next file and fails the whole. `list` is called at
 * most once more, shared by every file that meets a `403`. Returns the
 * local hash of each file.
 */
export async function downloadDraftTo(
	files: DraftFile[],
	target: (path: string) => Promise<string>,
	list: () => Promise<DraftFile[]>,
	fetchFn: typeof fetch = fetch
): Promise<Map<string, string>> {
	let relisted: Promise<DraftFile[]> | undefined;
	const relist = () => (relisted ??= list());
	const hashes = new Map<string, string>();
	let next = 0;
	let failure: { error: unknown } | null = null;
	const worker = async () => {
		while (failure === null && next < files.length) {
			const file = files[next++]!;
			try {
				hashes.set(
					file.path,
					await downloadDraftFileTo(file, await target(file.path), relist, fetchFn)
				);
			} catch (error) {
				failure ??= { error };
			}
		}
	};
	// Every worker ends before this returns, so no write lands after a failure's clean-up.
	await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, files.length) }, worker));
	if (failure) throw (failure as { error: unknown }).error;
	return hashes;
}

/**
 * A file the draft and the folder disagree on: `remoteSha256` is the
 * draft's hash, `null` when the draft has no such file. A conflict the
 * sync reports also says, in `localSha256`, whether this folder has the
 * file (`null`: it does not, so keeping "mine" deletes it from the draft),
 * and `reconciled` when the reconciliation of a folder with no bases found
 * it (nobody knows which side changed it).
 */
export interface Conflict extends DraftConflict {
	localSha256?: string | null;
	reconciled?: true;
}

/**
 * A path from the server the sync may compare, write or delete: in the
 * file set and portable, as the sync's own files are. Every write or
 * delete still goes through `resolveInside` / `resolveWritable`.
 */
function isSyncablePath(path: string): boolean {
	return isAcceptedProjectPath(path) && isPortableProjectPath(path);
}

/**
 * The hash the sync will see for `bytes` once they are on disk at `path`:
 * a text file is read as UTF-8, so bytes that are not valid UTF-8 hash
 * differently from the draft's.
 */
export function localHashOf(path: string, bytes: Buffer): string {
	const encoding = projectFileEncoding(path);
	return hashContent({
		encoding,
		content: bytes.toString(encoding === 'base64' ? 'base64' : 'utf-8'),
	});
}

function byPath(a: Conflict, b: Conflict): number {
	return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/** `true` when the draft's manifest `file` stores the same as the local `content`. */
async function sameManifest(
	file: DraftFile,
	content: string,
	relist: () => Promise<DraftFile[]>
): Promise<boolean> {
	const bytes = await downloadDraftFile(file, relist);
	return manifestsEquivalent(content, bytes.toString('utf-8'));
}

/**
 * First agreement of a folder that has no bases with the cloud draft
 * (a folder linked by an older CLI, `poli link --existing`, `poli init
 * --starter`). A local file with the draft's hash, or a manifest that
 * stores the same, gets that base; a file only the folder has stays
 * unbased (sent later with base `null`); a file that differs, or one only
 * the draft has, is a conflict. Records the bases and the conflicts (as
 * pending, so a later process still finds them), sends nothing, and
 * returns the conflicts sorted by path.
 */
export async function reconcileDraft(
	ctx: CloudContext,
	cwd: string,
	client: ApiClient,
	homeDir?: string
): Promise<Conflict[]> {
	// Local first: a file set over the limits fails before any request.
	const local = await readSyncableFiles(cwd);
	const list = () => client.listDraftFiles(ctx.session, ctx.orgId, ctx.projectId);
	const listing = await list();
	const bases: Record<string, DraftBase> = {};
	const conflicts: Conflict[] = [];
	for (const file of listing) {
		// A path this CLI would never write is not this folder's to settle.
		if (!isSyncablePath(file.path)) continue;
		const hash = local.hashes.get(file.path);
		const same =
			hash !== undefined &&
			(hash === file.sha256 ||
				(file.path === MANIFEST_FILENAME &&
					(await sameManifest(file, local.contents.get(file.path)!, list))));
		if (same) bases[file.path] = { server: file.sha256, local: hash };
		else conflicts.push({ path: file.path, remoteSha256: file.sha256 });
	}
	conflicts.sort(byPath);
	const pending: PendingConflict[] = conflicts.map((c) => ({
		...c,
		localSha256: local.hashes.get(c.path) ?? null,
		reconciled: true,
	}));
	await writeBases(cwd, ctx.projectId, bases, homeDir, pending);
	return conflicts;
}

/**
 * Settles, without asking, the conflicts of a refused sync that are not
 * one (decision: same bytes are the same file): the draft already holds the
 * local bytes (a sync whose answer was lost), the manifest stores the same,
 * or the file is gone on both sides. Records their bases and returns the
 * others.
 */
export async function settleConflicts(
	ctx: CloudContext,
	cwd: string,
	client: ApiClient,
	conflicts: Conflict[],
	local: Pick<SyncableFiles, 'contents' | 'hashes'>,
	homeDir?: string
): Promise<Conflict[]> {
	const list = () => client.listDraftFiles(ctx.session, ctx.orgId, ctx.projectId);
	let listing: Promise<DraftFile[]> | undefined;
	const set: Record<string, DraftBase> = {};
	const remove: string[] = [];
	const left: Conflict[] = [];
	for (const conflict of conflicts) {
		const hash = local.hashes.get(conflict.path);
		if (conflict.remoteSha256 === null && hash === undefined) {
			remove.push(conflict.path);
			continue;
		}
		if (hash !== undefined && conflict.remoteSha256 === hash) {
			set[conflict.path] = { server: hash, local: hash };
			continue;
		}
		if (conflict.path === MANIFEST_FILENAME && hash !== undefined) {
			const file = (await (listing ??= list())).find(
				(f) => f.path === conflict.path && f.sha256 === conflict.remoteSha256
			);
			if (file && (await sameManifest(file, local.contents.get(file.path)!, list))) {
				set[file.path] = { server: file.sha256, local: hash };
				continue;
			}
		}
		left.push(conflict);
	}
	if (Object.keys(set).length > 0 || remove.length > 0) {
		await updateBases(
			cwd,
			ctx.projectId,
			{ set, remove, removePending: [...Object.keys(set), ...remove] },
			homeDir
		);
	}
	return left;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PAGINATION_KEYS = ['orphanThreshold', 'cssRenderingPrecision'];

/**
 * The local manifest with the fields the API stores (`manifestProjection`)
 * taken from the cloud's: `cloud` and every other key stay as they are.
 */
function mergeCloudManifest(localText: string | null, serverText: string): string {
	let server: unknown;
	try {
		server = JSON.parse(serverText);
	} catch {
		server = undefined;
	}
	if (!isRecord(server)) {
		throw new DownloadError(`The cloud's ${MANIFEST_FILENAME} is not a JSON object.`);
	}
	let local: unknown;
	try {
		local = localText === null ? undefined : JSON.parse(localText);
	} catch {
		local = undefined;
	}
	const out: Record<string, unknown> = isRecord(local) ? { ...local } : {};

	const project = isRecord(out.project) ? { ...out.project } : {};
	const name = isRecord(server.project) ? server.project.name : undefined;
	if (name === undefined) delete project.name;
	else project.name = name;
	out.project = project;

	const engine = isRecord(out.engine) ? { ...out.engine } : {};
	const pagination = isRecord(engine.paginationOptions) ? { ...engine.paginationOptions } : {};
	const serverEngine = isRecord(server.engine) ? server.engine : {};
	const serverPagination = isRecord(serverEngine.paginationOptions)
		? serverEngine.paginationOptions
		: {};
	for (const key of PAGINATION_KEYS) {
		if (serverPagination[key] === undefined) delete pagination[key];
		else pagination[key] = serverPagination[key];
	}
	if (Object.keys(pagination).length > 0) engine.paginationOptions = pagination;
	else delete engine.paginationOptions;
	if (Object.keys(engine).length > 0) out.engine = engine;
	else delete out.engine;

	for (const key of ['fonts', 'templates']) {
		if (Array.isArray(server[key])) out[key] = server[key];
		else delete out[key];
	}
	return JSON.stringify(out, null, '\t') + '\n';
}

async function readLocalText(cwd: string, path: string): Promise<string | null> {
	try {
		return await readFile(await resolveWritable(cwd, path), 'utf-8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw err;
	}
}

/** Deletes a regular file of the project; a symlink or anything else at `path` is left alone. */
async function removeLocalFile(cwd: string, path: string): Promise<void> {
	const target = await resolveInside(cwd, path);
	const stats = await lstat(target).catch(() => null);
	if (stats?.isFile()) await unlink(target);
}

/**
 * Applies the user's choice to each conflict and records both hashes:
 *
 * - `mine`: the draft's current hash becomes the base, so the next sync
 *   sends the local file over it (or, `null`, sends it as new).
 * - `theirs`: the draft is listed afresh; a file whose hash moved again
 *   since the conflict, or whose local file changed since then, is not
 *   written and comes back as still in conflict. Otherwise the verified
 *   download replaces the local file (the manifest keeps `cloud` and its
 *   client-only keys), or, `null`, the local file is deleted.
 *
 * Resolved paths leave the folder's pending conflicts. A folder with no
 * entry in the store (never reconciled, or forgotten) is left untouched:
 * every resolution comes back as still open, and the next sync reconciles.
 *
 * Returns the conflicts still open, with the draft's current hash.
 */
export async function resolveConflicts(
	ctx: CloudContext,
	cwd: string,
	client: ApiClient,
	resolutions: Array<{ path: string; choice: 'mine' | 'theirs'; remoteSha256: string | null }>,
	homeDir?: string
): Promise<Conflict[]> {
	for (const { path } of resolutions) {
		if (!isSyncablePath(path)) {
			throw new DraftListingError(`This CLI will not write ${quote(path)}.`);
		}
	}
	const pending = await readPending(cwd, ctx.projectId, homeDir);
	if (!pending) return resolutions.map(({ path, remoteSha256 }) => ({ path, remoteSha256 }));
	const atConflict = new Map(pending.map((p) => [p.path, p]));

	const list = () => client.listDraftFiles(ctx.session, ctx.orgId, ctx.projectId);
	let fresh: Map<string, DraftFile> | undefined;
	let local: SyncableFiles | undefined;
	const set: Record<string, DraftBase> = {};
	const remove: string[] = [];
	const left: PendingConflict[] = [];

	for (const { path, choice, remoteSha256 } of resolutions) {
		if (choice === 'mine') {
			if (remoteSha256 === null) remove.push(path);
			// `local` is set to the draft's hash too: unless the local bytes
			// are the draft's, it differs from them, so the next sync sends
			// the file, with the draft's hash as its base.
			else set[path] = { server: remoteSha256, local: remoteSha256 };
			continue;
		}

		fresh ??= new Map((await list()).map((f) => [f.path, f]));
		local ??= await readSyncableFiles(cwd);
		const now = fresh.get(path);
		const localNow = local.hashes.get(path) ?? null;
		const localThen = atConflict.get(path)?.localSha256;
		// Either side moved since the user saw the conflict: taking the
		// draft's now would drop a change they never saw.
		if (
			(now?.sha256 ?? null) !== remoteSha256 ||
			(localThen !== undefined && localThen !== localNow)
		) {
			left.push({ path, remoteSha256: now?.sha256 ?? null, localSha256: localNow });
			continue;
		}
		if (!now) {
			await removeLocalFile(cwd, path);
			remove.push(path);
			continue;
		}
		const bytes = await downloadDraftFile(now, list);
		const written =
			path === MANIFEST_FILENAME
				? Buffer.from(
						mergeCloudManifest(await readLocalText(cwd, path), bytes.toString('utf-8'))
					)
				: bytes;
		await safeWriteFile(cwd, path, written);
		set[path] = { server: now.sha256, local: localHashOf(path, written) };
	}

	const resolved = resolutions.map((r) => r.path).filter((p) => !left.some((l) => l.path === p));
	await updateBases(
		cwd,
		ctx.projectId,
		{ set, remove, removePending: resolved, addPending: left },
		homeDir
	);
	return left.map(({ path, remoteSha256 }) => ({ path, remoteSha256 }));
}
