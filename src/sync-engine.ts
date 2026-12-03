import { createHash } from 'node:crypto';
import {
	ApiError,
	OrgMigratingError,
	type ProjectFileEntry,
	type PatchFilesResult,
} from './api-client.js';
import { toProjectFileEntry } from './project-files.js';

/** SHA-256 of the file's bytes: a `base64` entry is decoded first, so the hash matches the server's. */
export function hashContent(entry: Pick<ProjectFileEntry, 'encoding' | 'content'>): string {
	const bytes =
		entry.encoding === 'base64'
			? Buffer.from(entry.content, 'base64')
			: Buffer.from(entry.content, 'utf8');
	return createHash('sha256').update(bytes).digest('hex');
}

export interface ComputeDeltaResult {
	added: ProjectFileEntry[];
	modified: ProjectFileEntry[];
	deleted: string[];
	newHashes: Map<string, string>;
}

const NETWORK_BACKOFF_SCHEDULE_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const MIGRATING_RETRY_DELAY_MS = 5000;

export interface SyncWithRetryOptions {
	syncFn: () => Promise<PatchFilesResult>;
	sleepFn?: (ms: number) => Promise<void>;
	signal?: AbortSignal;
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
			if (err instanceof ApiError) {
				// Any other typed API error is non-retryable — surface to caller.
				throw err;
			}
			// Treat anything else (TypeError fetch failed, ECONNRESET, …) as transient
			// network failure and back off exponentially.
			const delay =
				NETWORK_BACKOFF_SCHEDULE_MS[
					Math.min(networkAttempt, NETWORK_BACKOFF_SCHEDULE_MS.length - 1)
				];
			networkAttempt += 1;
			await sleep(delay);
		}
	}
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computeDelta(
	oldHashes: Map<string, string>,
	newFiles: Map<string, string>
): ComputeDeltaResult {
	const added: ProjectFileEntry[] = [];
	const modified: ProjectFileEntry[] = [];
	const deleted: string[] = [];
	const newHashes = new Map<string, string>();

	for (const [path, content] of newFiles) {
		const entry = toProjectFileEntry(path, content);
		const newHash = hashContent(entry);
		newHashes.set(path, newHash);
		const oldHash = oldHashes.get(path);
		if (oldHash === undefined) {
			added.push(entry);
		} else if (oldHash !== newHash) {
			modified.push(entry);
		}
	}

	for (const path of oldHashes.keys()) {
		if (!newFiles.has(path)) {
			deleted.push(path);
		}
	}

	return { added, modified, deleted, newHashes };
}
