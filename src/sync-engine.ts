import { createHash } from 'node:crypto';
import {
	ApiError,
	OrgMigratingError,
	type ProjectFileEntry,
	type PatchFilesResult,
} from './api-client.js';
import { ExitCode } from './exit-codes.js';
import { UploadError } from './staged-upload.js';

/** SHA-256 of the file's bytes: a `base64` entry is decoded first, so the hash matches the server's. */
export function hashContent(entry: Pick<ProjectFileEntry, 'encoding' | 'content'>): string {
	const bytes =
		entry.encoding === 'base64'
			? Buffer.from(entry.content, 'base64')
			: Buffer.from(entry.content, 'utf8');
	return createHash('sha256').update(bytes).digest('hex');
}

const NETWORK_BACKOFF_SCHEDULE_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const MIGRATING_RETRY_DELAY_MS = 5000;

export interface SyncWithRetryOptions {
	syncFn: () => Promise<PatchFilesResult>;
	/** Resolves after `ms`, or early once `signal` aborts. */
	sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
	signal?: AbortSignal;
	/**
	 * Attempts that may fail on the network before the sync gives up with a
	 * `NetworkUnreachableError` (exit 3). Absent: it retries until it gets
	 * through or `signal` aborts, as `poli dev` does.
	 */
	maxNetworkAttempts?: number;
}

/** The API could not be reached within the attempts allowed. Exits 3. */
export class NetworkUnreachableError extends Error {
	readonly exitCode = ExitCode.NETWORK_OR_API_ERROR;
}

export async function syncWithRetry(
	options: SyncWithRetryOptions
): Promise<PatchFilesResult> {
	const sleep = options.sleepFn ?? defaultSleep;
	let networkAttempt = 0;

	while (true) {
		if (options.signal?.aborted) {
			throw new Error('Sync aborted.');
		}

		try {
			const result = await options.syncFn();
			return result;
		} catch (err) {
			if (options.signal?.aborted) {
				throw new Error('Sync aborted.');
			}
			if (err instanceof OrgMigratingError) {
				await sleep(MIGRATING_RETRY_DELAY_MS);
				continue;
			}
			// Any other typed API error, or an upload storage refused, is not retried.
			if (err instanceof ApiError || (err instanceof UploadError && !err.retryable)) {
				throw err;
			}
			// Treat anything else (TypeError fetch failed, ECONNRESET, …) as transient
			// network failure and back off exponentially.
			const delay =
				NETWORK_BACKOFF_SCHEDULE_MS[
					Math.min(networkAttempt, NETWORK_BACKOFF_SCHEDULE_MS.length - 1)
				];
			networkAttempt += 1;
			if (
				options.maxNetworkAttempts !== undefined &&
				networkAttempt >= options.maxNetworkAttempts
			) {
				throw new NetworkUnreachableError(
					`Could not reach the Poli Page API after ${networkAttempt} attempts: ${
						err instanceof Error ? err.message : String(err)
					}`,
					{ cause: err }
				);
			}
			await sleep(delay, options.signal);
		}
	}
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener('abort', done, { once: true });
	});
}
