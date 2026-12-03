import { createHash } from 'node:crypto';
import type { DraftFile } from './api-client.js';
import { ExitCode } from './exit-codes.js';
import { oneLine } from './output.js';
import { isAcceptedProjectPath, isPortableProjectPath } from './project-files.js';
import { assertSafeRelativePath } from './security/paths.js';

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
/** What one clone holds in memory before it writes anything. */
export const MAX_CLONE_BYTES = 20 * 1024 * 1024;

/**
 * Per file, request and body together. A file is at most 5 MiB: 60 s lets
 * it through at about 700 kbit/s, and still ends a stalled transfer well
 * before the listing's URLs (valid at least 15 minutes) expire.
 */
const DOWNLOAD_TIMEOUT_MS = 60_000;

export function sha256Hex(bytes: Uint8Array | string): string {
	return createHash('sha256').update(bytes).digest('hex');
}

function quote(path: string): string {
	return JSON.stringify(oneLine(path));
}

function downloadError(path: string, reason: string): DownloadError {
	return new DownloadError(`Could not download ${quote(path)}: ${reason}.`);
}

type Attempt = { bytes: Buffer } | { forbidden: true };

async function fetchVerified(file: DraftFile, url: string, fetchFn: typeof fetch): Promise<Attempt> {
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
		return { forbidden: true };
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw downloadError(file.path, `the storage answered HTTP ${response.status}`);
	}

	const chunks: Uint8Array[] = [];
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
				chunks.push(value);
			}
		} catch (err) {
			if (err instanceof DownloadError) throw err;
			throw downloadError(file.path, 'the transfer failed');
		}
	}
	const bytes = Buffer.concat(chunks, total);
	if (bytes.length !== file.size) throw downloadError(file.path, 'it is smaller than listed');
	if (sha256Hex(bytes) !== file.sha256) {
		throw downloadError(file.path, 'its content does not match the listed hash');
	}
	return { bytes };
}

/**
 * Downloads one listed file and checks its size and SHA-256 against the
 * listing, reading at most `file.size` bytes. A `403` (the presigned URL
 * expired) lists the draft again once and retries with the new URL; the
 * bytes must still match the original listing, so a file changed in the
 * meantime fails rather than mixing two states of the draft.
 */
export async function downloadDraftFile(
	file: DraftFile,
	relist: () => Promise<DraftFile[]>,
	fetchFn: typeof fetch = fetch
): Promise<Buffer> {
	const first = await fetchVerified(file, file.url, fetchFn);
	if ('bytes' in first) return first.bytes;

	let fresh: DraftFile | undefined;
	try {
		fresh = (await relist()).find((f) => f.path === file.path);
	} catch {
		throw downloadError(file.path, 'access was refused and the draft could not be listed again');
	}
	if (!fresh) throw downloadError(file.path, 'it is no longer in the draft');
	if (fresh.sha256 !== file.sha256 || fresh.size !== file.size) {
		throw downloadError(file.path, 'it changed in the cloud during the download; try again');
	}
	const second = await fetchVerified(file, fresh.url, fetchFn);
	if ('bytes' in second) return second.bytes;
	throw downloadError(file.path, 'access was refused');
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
	const total = files.reduce((sum, f) => sum + f.size, 0);
	if (total > MAX_CLONE_BYTES) {
		throw new DraftListingError('The draft is larger than 20 MiB, the most a clone downloads.');
	}

	const seen = new Set<string>();
	const folders = new Set<string>();
	for (const { path } of files) {
		let safe = isAcceptedProjectPath(path) && isPortableProjectPath(path);
		if (safe) {
			try {
				assertSafeRelativePath(path);
			} catch {
				safe = false;
			}
		}
		if (!safe) {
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
 * Downloads every listed file into memory, `DOWNLOAD_CONCURRENCY` at a
 * time; the first failure fails the whole. `list` is called at most once
 * more, shared by every file that meets a `403`.
 */
export async function downloadDraft(
	files: DraftFile[],
	list: () => Promise<DraftFile[]>,
	fetchFn: typeof fetch = fetch
): Promise<Map<string, Buffer>> {
	let relisted: Promise<DraftFile[]> | undefined;
	const relist = () => (relisted ??= list());
	const out = new Map<string, Buffer>();
	let next = 0;
	let failed = false;
	const worker = async () => {
		while (!failed && next < files.length) {
			const file = files[next++]!;
			try {
				out.set(file.path, await downloadDraftFile(file, relist, fetchFn));
			} catch (err) {
				failed = true;
				throw err;
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, files.length) }, worker)
	);
	return out;
}
