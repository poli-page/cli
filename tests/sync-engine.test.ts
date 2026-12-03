import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { computeDelta, hashContent, syncWithRetry } from '../src/sync-engine.js';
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
		expect(hashContent({ encoding: 'base64', content: bytes.toString('base64') })).toBe(expected);
		expect(hashContent({ encoding: 'base64', content: bytes.toString('base64') })).not.toBe(
			hashContent(utf8(bytes.toString('base64')))
		);
	});

	it('hashes a text file by its UTF-8 bytes', () => {
		const expected = createHash('sha256').update(Buffer.from('caf\u00e9', 'utf8')).digest('hex');
		expect(hashContent(utf8('caf\u00e9'))).toBe(expected);
	});
});

describe('computeDelta', () => {
	it('on first run (empty oldHashes), all files are added', () => {
		const oldHashes = new Map<string, string>();
		const newFiles = new Map<string, string>([
			['templates/inv.html', '<h1>invoice</h1>'],
			['templates/inv.json', '{"foo": 1}'],
		]);

		const delta = computeDelta(oldHashes, newFiles);

		expect(delta.added).toHaveLength(2);
		expect(delta.modified).toHaveLength(0);
		expect(delta.deleted).toHaveLength(0);
		expect(delta.added.map((e) => e.path).sort()).toEqual([
			'templates/inv.html',
			'templates/inv.json',
		]);
		expect(delta.newHashes.size).toBe(2);
	});

	it('classifies a content change as `modified`, not `added`', () => {
		const oldHashes = new Map([['templates/inv.html', hashContent(utf8('<h1>old</h1>'))]]);
		const newFiles = new Map([['templates/inv.html', '<h1>new</h1>']]);

		const delta = computeDelta(oldHashes, newFiles);

		expect(delta.added).toHaveLength(0);
		expect(delta.modified).toEqual([
			{ path: 'templates/inv.html', encoding: 'utf8', content: '<h1>new</h1>' },
		]);
		expect(delta.deleted).toHaveLength(0);
	});

	it('tags each added or modified entry with its encoding', () => {
		const oldHashes = new Map([['assets/images/logo.png', hashContent({ encoding: 'base64', content: 'b2xk' })]]);
		const newFiles = new Map([
			['assets/images/logo.png', 'bmV3'],
			['assets/fonts/inter.woff2', 'd09GMg=='],
			['partials/header.html', '<header></header>'],
		]);

		const delta = computeDelta(oldHashes, newFiles);

		expect(delta.modified).toEqual([
			{ path: 'assets/images/logo.png', encoding: 'base64', content: 'bmV3' },
		]);
		expect(delta.added).toEqual([
			{ path: 'assets/fonts/inter.woff2', encoding: 'base64', content: 'd09GMg==' },
			{ path: 'partials/header.html', encoding: 'utf8', content: '<header></header>' },
		]);
	});

	it('classifies a missing file as `deleted`', () => {
		const oldHashes = new Map([['templates/old.html', hashContent(utf8('<h1>old</h1>'))]]);
		const newFiles = new Map<string, string>();

		const delta = computeDelta(oldHashes, newFiles);

		expect(delta.deleted).toEqual(['templates/old.html']);
		expect(delta.newHashes.size).toBe(0);
	});

	it('omits unchanged files from all three lists', () => {
		const content = '<h1>same</h1>';
		const oldHashes = new Map([['templates/inv.html', hashContent(utf8(content))]]);
		const newFiles = new Map([['templates/inv.html', content]]);

		const delta = computeDelta(oldHashes, newFiles);

		expect(delta.added).toHaveLength(0);
		expect(delta.modified).toHaveLength(0);
		expect(delta.deleted).toHaveLength(0);
		expect(delta.newHashes.get('templates/inv.html')).toBe(hashContent(utf8(content)));
	});

	it('handles a mixed delta (added + modified + deleted + unchanged)', () => {
		const oldHashes = new Map([
			['kept.html', hashContent(utf8('same'))],
			['changed.html', hashContent(utf8('old'))],
			['removed.html', hashContent(utf8('gone'))],
		]);
		const newFiles = new Map([
			['kept.html', 'same'],
			['changed.html', 'new'],
			['brand-new.html', 'fresh'],
		]);

		const delta = computeDelta(oldHashes, newFiles);

		expect(delta.added.map((e) => e.path)).toEqual(['brand-new.html']);
		expect(delta.modified.map((e) => e.path)).toEqual(['changed.html']);
		expect(delta.deleted).toEqual(['removed.html']);
		expect(delta.newHashes.size).toBe(3);
		expect(delta.newHashes.has('removed.html')).toBe(false);
		expect(delta.newHashes.has('brand-new.html')).toBe(true);
	});

	it('returns a fresh newHashes map (does not mutate oldHashes)', () => {
		const oldHashes = new Map([['x', hashContent(utf8('a'))]]);
		const newFiles = new Map([['x', 'b']]);

		const delta = computeDelta(oldHashes, newFiles);

		expect(oldHashes.get('x')).toBe(hashContent(utf8('a')));
		expect(delta.newHashes.get('x')).toBe(hashContent(utf8('b')));
		expect(delta.newHashes).not.toBe(oldHashes);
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
});
