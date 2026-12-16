import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { hashContent, syncWithRetry } from '../src/sync-engine.js';
import { errorToExitCode } from '../src/exit-codes.js';
import { UploadError } from '../src/staged-upload.js';
import {
	OrgMigratingError,
	DraftConflictError,
	NotAMemberError,
	UnsupportedFileTypeError,
	type PatchFilesResult,
} from '../src/api-client.js';

const utf8 = (content: string) => ({ encoding: 'utf8' as const, content });

describe('hashContent', () => {
	it('returns a hex sha256 digest of the content', () => {
		const a = hashContent(utf8('hello'));
		const b = hashContent(utf8('hello'));
		const c = hashContent(utf8('hello!'));
		expect(a).toBe(b);
		expect(a).not.toBe(c);
		expect(a).toMatch(/^[0-9a-f]{64}$/);
	});

	it('hashes an asset by its bytes', () => {
		const bytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x10]);
		const expected = createHash('sha256').update(bytes).digest('hex');
		expect(hashContent({ encoding: 'base64', content: bytes.toString('base64') })).toBe(
			expected
		);
		expect(hashContent({ encoding: 'base64', content: bytes.toString('base64') })).not.toBe(
			hashContent(utf8(bytes.toString('base64')))
		);
	});

	it('hashes a text file by its UTF-8 bytes', () => {
		const expected = createHash('sha256')
			.update(Buffer.from('caf\u00e9', 'utf8'))
			.digest('hex');
		expect(hashContent(utf8('caf\u00e9'))).toBe(expected);
	});
});

describe('syncWithRetry', () => {
	it('syncWithRetry does not retry a conflict', async () => {
		const sleepFn = vi.fn().mockResolvedValue(undefined);
		const conflict = new DraftConflictError('conflict', undefined, {
			error: 'DRAFT_CONFLICT',
			conflicts: [{ path: 'a.html', remoteSha256: null }],
		});
		const syncFn = vi.fn().mockRejectedValue(conflict);
		await expect(syncWithRetry({ syncFn, sleepFn })).rejects.toBe(conflict);
		expect(syncFn).toHaveBeenCalledTimes(1);
		expect(sleepFn).not.toHaveBeenCalled();
	});

	const fakeResult: PatchFilesResult = { syncedAt: '2026-05-06T10:00:00.000Z', files: [] };

	it('returns immediately on success without sleeping', async () => {
		const sleepFn = vi.fn().mockResolvedValue(undefined);
		const syncFn = vi.fn().mockResolvedValue(fakeResult);

		const result = await syncWithRetry({ syncFn, sleepFn });

		expect(result).toEqual(fakeResult);
		expect(syncFn).toHaveBeenCalledTimes(1);
		expect(sleepFn).not.toHaveBeenCalled();
	});

	it('retries network errors with exponential backoff (1s, 2s, 4s, …) capped at 30s', async () => {
		const sleepFn = vi.fn().mockResolvedValue(undefined);
		const syncFn = vi
			.fn()
			.mockRejectedValueOnce(new TypeError('fetch failed'))
			.mockRejectedValueOnce(new TypeError('fetch failed'))
			.mockRejectedValueOnce(new TypeError('fetch failed'))
			.mockResolvedValue(fakeResult);

		const result = await syncWithRetry({ syncFn, sleepFn });

		expect(result).toEqual(fakeResult);
		expect(syncFn).toHaveBeenCalledTimes(4);
		expect(sleepFn.mock.calls.map((c) => c[0])).toEqual([1000, 2000, 4000]);
	});

	it('caps the backoff at 30s after enough retries', async () => {
		const sleepFn = vi.fn().mockResolvedValue(undefined);
		// 1, 2, 4, 8, 16, 30, 30 → 7 sleeps before success on 8th attempt
		const failures = Array.from({ length: 7 }, () => new TypeError('fetch failed'));
		const syncFn = vi.fn();
		for (const err of failures) {
			syncFn.mockRejectedValueOnce(err);
		}
		syncFn.mockResolvedValue(fakeResult);

		await syncWithRetry({ syncFn, sleepFn });

		expect(sleepFn.mock.calls.map((c) => c[0])).toEqual([
			1000, 2000, 4000, 8000, 16000, 30000, 30000,
		]);
	});

	it('handles ORGANIZATION_MIGRATING by sleeping 5s and retrying', async () => {
		const sleepFn = vi.fn().mockResolvedValue(undefined);
		const syncFn = vi
			.fn()
			.mockRejectedValueOnce(new OrgMigratingError('migrating'))
			.mockResolvedValue(fakeResult);

		const result = await syncWithRetry({ syncFn, sleepFn });

		expect(result).toEqual(fakeResult);
		expect(syncFn).toHaveBeenCalledTimes(2);
		expect(sleepFn).toHaveBeenCalledWith(5000);
	});

	it('throws immediately on non-retryable ApiError (e.g. NOT_A_MEMBER)', async () => {
		const sleepFn = vi.fn();
		const syncFn = vi.fn().mockRejectedValue(new NotAMemberError('not a member'));

		await expect(syncWithRetry({ syncFn, sleepFn })).rejects.toBeInstanceOf(NotAMemberError);
		expect(syncFn).toHaveBeenCalledTimes(1);
		expect(sleepFn).not.toHaveBeenCalled();
	});

	it('throws immediately on UNSUPPORTED_FILE_TYPE (non-retryable)', async () => {
		const sleepFn = vi.fn();
		const syncFn = vi
			.fn()
			.mockRejectedValue(new UnsupportedFileTypeError('unsupported file type'));

		await expect(syncWithRetry({ syncFn, sleepFn })).rejects.toBeInstanceOf(
			UnsupportedFileTypeError
		);
		expect(syncFn).toHaveBeenCalledTimes(1);
		expect(sleepFn).not.toHaveBeenCalled();
	});

	it('retries an upload whose request failed, not one storage refused', async () => {
		const sleepFn = vi.fn();
		const refused = new UploadError('Could not upload "a.png": HTTP 400.');
		const syncFn = vi
			.fn()
			.mockRejectedValueOnce(new UploadError('Could not upload "a.png": failed.', true))
			.mockRejectedValue(refused);

		await expect(syncWithRetry({ syncFn, sleepFn })).rejects.toBe(refused);
		expect(syncFn).toHaveBeenCalledTimes(2);
		expect(sleepFn).toHaveBeenCalledTimes(1);
	});

	it('respects an abort signal between retries', async () => {
		const sleepFn = vi.fn().mockResolvedValue(undefined);
		const controller = new AbortController();
		const syncFn = vi.fn().mockImplementation(async () => {
			controller.abort();
			throw new TypeError('fetch failed');
		});

		await expect(syncWithRetry({ syncFn, sleepFn, signal: controller.signal })).rejects.toThrow(
			/abort/i
		);
		expect(syncFn).toHaveBeenCalledTimes(1);
	});

	describe('with maxNetworkAttempts', () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		it('gives up after that many network failures, backing off 1, 2, 4 and 8 s, and exits 3', async () => {
			vi.useFakeTimers();
			const cause = new TypeError('fetch failed');
			const syncFn = vi.fn().mockRejectedValue(cause);
			const settled = vi.fn();
			const run = syncWithRetry({ syncFn, maxNetworkAttempts: 5 }).then(
				() => settled('resolved'),
				(err: unknown) => {
					settled('rejected');
					return err;
				}
			);

			for (const [delay, attempts] of [
				[1000, 2],
				[2000, 3],
				[4000, 4],
				[8000, 5],
			] as const) {
				await vi.advanceTimersByTimeAsync(delay - 1);
				expect(syncFn).toHaveBeenCalledTimes(attempts - 1);
				await vi.advanceTimersByTimeAsync(1);
				expect(syncFn).toHaveBeenCalledTimes(attempts);
			}
			const err = await run;
			expect(settled).toHaveBeenCalledWith('rejected');
			expect(syncFn).toHaveBeenCalledTimes(5);
			expect(err).toBeInstanceOf(Error);
			expect((err as Error).message).toMatch(
				/could not reach the Poli Page API after 5 attempts/i
			);
			expect((err as Error).cause).toBe(cause);
			expect(errorToExitCode(err)).toBe(3);
		});

		it('a success within the bound returns the result', async () => {
			const sleepFn = vi.fn().mockResolvedValue(undefined);
			const syncFn = vi
				.fn()
				.mockRejectedValueOnce(new TypeError('fetch failed'))
				.mockResolvedValue(fakeResult);

			await expect(
				syncWithRetry({ syncFn, sleepFn, maxNetworkAttempts: 2 })
			).resolves.toEqual(fakeResult);
		});

		it('an abort during the backoff stops at once', async () => {
			vi.useFakeTimers();
			const controller = new AbortController();
			const syncFn = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
			const run = syncWithRetry({
				syncFn,
				signal: controller.signal,
				maxNetworkAttempts: 5,
			}).catch((err: unknown) => err);
			await vi.advanceTimersByTimeAsync(0);
			expect(syncFn).toHaveBeenCalledTimes(1);

			controller.abort();
			await vi.advanceTimersByTimeAsync(0);

			expect(((await run) as Error).message).toMatch(/abort/i);
			expect(syncFn).toHaveBeenCalledTimes(1);
		});
	});
});
