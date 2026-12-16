/**
 * Staged uploads (ADR-020, api-spec §8.15, cli-spec `poli dev` "Staged
 * uploads"): the files of a draft sync or a publish go straight to the
 * bucket through presigned `PUT`s, then the sync or the publish that names
 * the upload commits them. The same flow as the editor's
 * (`electron/staged-upload.ts`).
 */
import { createHash } from 'node:crypto';
import {
	ApiError,
	type DeclaredFile,
	type PatchFilesBody,
	type PatchFilesResult,
	type PreparedUpload,
	type PublishBody,
	type ProjectFileEntry,
	type UploadUrl,
} from './api-client.js';
import { MANIFEST_FILENAME } from './constants.js';
import { ExitCode } from './exit-codes.js';
import { oneLine } from './output.js';

/** Files sent at once. */
const UPLOAD_CONCURRENCY = 4;

/**
 * Bound of one `PUT`: 4 files of 10 MiB sent at once share the uplink, so a
 * file at the cap takes 4 minutes on a 1.4 Mbit/s uplink, and a stalled
 * socket still ends.
 */
const UPLOAD_TIMEOUT_MS = 240_000;

/**
 * The most a draft sync's serialized body carries inline (base64 included):
 * Lambda's 6 MB request limit, with room for the rest of the request.
 */
export const INLINE_SYNC_MAX_BYTES = 3 * 1024 * 1024;

/** The API's cap on a whole publish request body (api-spec §9.1). */
export const INLINE_PUBLISH_MAX_BYTES = 5 * 1024 * 1024;

/** JSON's framing of one entry, with room to spare: keys, quotes, a base. */
const ENTRY_OVERHEAD_BYTES = 200;

/**
 * A staged file that could not be sent; names the path, never the URL, and
 * exits 3. `retryable` when the request failed (the network) or storage
 * answered a transient status (5xx, 429): a sync backs off and tries again.
 * Any other refusal is not retried.
 */
export class UploadError extends Error {
	readonly exitCode = ExitCode.NETWORK_OR_API_ERROR;
	constructor(
		message: string,
		readonly retryable = false
	) {
		super(message);
	}
}

/** A file to stage: its declaration, and its bytes. */
export interface StagedFile extends DeclaredFile {
	bytes: Buffer;
}

/** The declaration of an inline entry's bytes. */
export function declare(
	entry: Pick<ProjectFileEntry, 'path' | 'encoding' | 'content'>
): StagedFile {
	const bytes = Buffer.from(entry.content, entry.encoding === 'base64' ? 'base64' : 'utf8');
	return {
		path: entry.path,
		size: bytes.length,
		sha256: createHash('sha256').update(bytes).digest('hex'),
		bytes,
	};
}

/**
 * Sends one staged file to its presigned URL with the headers the URL
 * fixes (`Content-Length`, `x-amz-checksum-sha256`), so S3 refuses other
 * bytes. Like a download URL it is a bearer credential: no auth header, no
 * redirect, never printed. `expired` on a `403` (its 15 minutes are over).
 */
export async function putStagedFile(
	file: UploadUrl,
	bytes: Buffer,
	fetchFn: typeof fetch = fetch
): Promise<'ok' | 'expired'> {
	let response: Response;
	try {
		response = await fetchFn(file.url, {
			method: 'PUT',
			headers: file.headers,
			body: bytes,
			redirect: 'error',
			signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
		});
	} catch {
		// The error may quote the URL: never pass it on.
		throw new UploadError(
			`Could not upload ${JSON.stringify(oneLine(file.path))}: the request failed.`,
			true
		);
	}
	await response.body?.cancel().catch(() => {});
	if (response.status === 403) return 'expired';
	if (response.ok) return 'ok';
	throw new UploadError(
		`Could not upload ${JSON.stringify(oneLine(file.path))}: the storage answered HTTP ${response.status}.`,
		response.status >= 500 || response.status === 429
	);
}

/**
 * Prepares an upload of `files` and sends every file the answer has a URL
 * for, `UPLOAD_CONCURRENCY` at a time. A `403` means a URL expired: the
 * upload is prepared once more (the new prepare supersedes the old one) and
 * sent again; a second expiry fails.
 */
export async function stageFiles(
	prepare: (files: DeclaredFile[]) => Promise<PreparedUpload>,
	files: StagedFile[],
	put: typeof putStagedFile = putStagedFile
): Promise<PreparedUpload> {
	const byPath = new Map(files.map((f) => [f.path, f]));
	const declared = files.map(({ path, sha256, size }) => ({ path, sha256, size }));
	for (let attempt = 0; ; attempt++) {
		const upload = await prepare(declared);
		let expired: string | null = null;
		let failure: { error: unknown } | null = null;
		let next = 0;
		// An expiry or a failure stops the others at their next file; every
		// worker ends before this returns, so no stale `PUT` races the retry.
		const worker = async () => {
			while (expired === null && failure === null && next < upload.files.length) {
				const file = upload.files[next++]!;
				try {
					if ((await put(file, byPath.get(file.path)!.bytes)) === 'expired') {
						expired ??= file.path;
					}
				} catch (error) {
					failure ??= { error };
				}
			}
		};
		await Promise.all(Array.from({ length: UPLOAD_CONCURRENCY }, worker));
		if (failure) throw (failure as { error: unknown }).error;
		if (expired === null) return upload;
		if (attempt > 0) {
			throw new UploadError(
				`Could not upload ${JSON.stringify(oneLine(expired))}: the storage refused it twice.`
			);
		}
	}
}

/** An upload the API no longer takes (expired, or superseded): prepared again, once. */
function isStaleUpload(err: unknown): boolean {
	return (
		err instanceof ApiError &&
		(err.code === 'UPLOAD_NOT_FOUND' || err.code === 'UPLOAD_NOT_OPEN')
	);
}

/**
 * Stages, then commits. A commit refused for its upload (`UPLOAD_NOT_FOUND`,
 * `UPLOAD_NOT_OPEN`) starts again from the prepare, once. Every other
 * refusal (`UPLOAD_IN_PROGRESS`: a commit of this caller still runs;
 * `UPLOAD_FILE_MISSING`, `UPLOAD_CHECKSUM_MISMATCH`: storage does not hold
 * what was declared) goes to the caller: running the command again is the fix.
 */
export async function stageAndCommit<T>(
	stage: () => Promise<PreparedUpload>,
	commit: (upload: PreparedUpload) => Promise<T>
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		const upload = await stage();
		try {
			return await commit(upload);
		} catch (err) {
			if (attempt > 0 || !isStaleUpload(err)) throw err;
		}
	}
}

/**
 * The size of the entries serialized, from above, without serializing them
 * whole: each entry alone, the sum stopping once it passes `cap`.
 */
export function inlineBytes(
	entries: Iterable<string | { path: string; content?: string }>,
	cap: number
): number {
	let total = 0;
	for (const e of entries) {
		const path = typeof e === 'string' ? e : e.path;
		const content = typeof e === 'string' ? '' : (e.content ?? '');
		// Escapes included: a `"` or a control character takes more room in JSON than in the file.
		total +=
			Buffer.byteLength(JSON.stringify(path)) +
			Buffer.byteLength(JSON.stringify(content)) +
			ENTRY_OVERHEAD_BYTES;
		if (total > cap) break;
	}
	return total;
}

/** The manifest always travels inline: the API stores it normalized (api-spec §8.10). */
export function isInlineOnly(path: string): boolean {
	return path === MANIFEST_FILENAME;
}

/**
 * Sends a draft sync. A body that fits `INLINE_SYNC_MAX_BYTES` goes inline,
 * as before. A larger one stages every added or modified file but the
 * manifest and commits them in the `PATCH` by `uploadId`, each with its
 * base, next to the inline manifest and the deletions.
 */
export async function patchDraft(
	prepare: (files: DeclaredFile[]) => Promise<PreparedUpload>,
	patch: (body: PatchFilesBody) => Promise<PatchFilesResult>,
	body: PatchFilesBody,
	put?: typeof putStagedFile
): Promise<PatchFilesResult> {
	const entries = [...body.added, ...body.modified, ...body.deleted];
	if (inlineBytes(entries, INLINE_SYNC_MAX_BYTES) <= INLINE_SYNC_MAX_BYTES) return patch(body);
	const inline = (e: ProjectFileEntry) => isInlineOnly(e.path);
	const staged = [...body.added, ...body.modified]
		.filter((e) => !inline(e))
		.map((entry) => ({ entry, file: declare(entry) }));
	return stageAndCommit(
		() =>
			stageFiles(
				prepare,
				staged.map((s) => s.file),
				put
			),
		(upload) =>
			patch({
				added: body.added.filter(inline),
				modified: body.modified.filter(inline),
				deleted: body.deleted,
				uploadId: upload.uploadId,
				files: staged.map(({ entry, file }) => ({
					path: file.path,
					sha256: file.sha256,
					...(entry.baseSha256 !== undefined && { baseSha256: entry.baseSha256 }),
				})),
			})
	);
}

/**
 * Sends a publish. A bundle whose inline body fits `INLINE_PUBLISH_MAX_BYTES`
 * goes inline, as before. A larger one declares every file but the manifest
 * (target: the publish's environment) and sends the bytes of those the
 * draft does not already hold with the same hash (`reused`, copied by the
 * API from the draft); the publish names them by hash, with `uploadId`.
 */
export async function publishBundle<T>(
	prepare: (files: DeclaredFile[]) => Promise<PreparedUpload>,
	publish: (body: PublishBody) => Promise<T>,
	body: Omit<PublishBody, 'files' | 'uploadId'> & { files: ProjectFileEntry[] },
	put?: typeof putStagedFile
): Promise<T> {
	const message = body.message ?? '';
	if (
		inlineBytes([message, ...body.files], INLINE_PUBLISH_MAX_BYTES) <= INLINE_PUBLISH_MAX_BYTES
	) {
		return publish(body);
	}
	const staged = body.files.filter((e) => !isInlineOnly(e.path)).map(declare);
	return stageAndCommit(
		() => stageFiles(prepare, staged, put),
		(upload) =>
			publish({
				...body,
				uploadId: upload.uploadId,
				files: [
					...body.files.filter((e) => isInlineOnly(e.path)),
					...staged.map(({ path, sha256 }) => ({ path, sha256 })),
				],
			})
	);
}
