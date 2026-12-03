import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DownloadError, downloadDraftFile } from '../src/draft-files.js';
import type { DraftFile } from '../src/api-client.js';
import { errorToExitCode } from '../src/exit-codes.js';

function sha(bytes: Buffer): string {
	return createHash('sha256').update(bytes).digest('hex');
}

const BYTES = Buffer.from('<h1>{{ title }}</h1>');

function draftFile(overrides: Partial<DraftFile> = {}): DraftFile {
	return {
		path: 'templates/invoice/invoice.html',
		size: BYTES.length,
		sha256: sha(BYTES),
		url: 'https://files.example/first?X-Amz-Signature=secret',
		expiresAt: '2099-01-01T00:00:00.000Z',
		...overrides,
	};
}

function fetchAnswering(...answers: Array<() => Response>) {
	const fn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
		const next = answers.shift();
		if (!next) throw new Error('unexpected fetch');
		return next();
	});
	return fn;
}

const ok = (body: BodyInit | null = BYTES) => () => new Response(body, { status: 200 });
const status = (code: number) => () => new Response('denied', { status: code });

async function failure(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (err) {
		return err as Error;
	}
	throw new Error('expected a failure');
}

describe('downloadDraftFile', () => {
	it('returns the bytes when size and hash match, without auth and without redirects', async () => {
		const fetchFn = fetchAnswering(ok());
		const relist = vi.fn(async () => []);

		const bytes = await downloadDraftFile(draftFile(), relist, fetchFn as typeof fetch);

		expect(bytes.equals(BYTES)).toBe(true);
		expect(relist).not.toHaveBeenCalled();
		const [url, init] = fetchFn.mock.calls[0]!;
		expect(url).toBe('https://files.example/first?X-Amz-Signature=secret');
		expect(init?.redirect).toBe('error');
		expect(init?.headers).toBeUndefined();
		expect(init?.signal).toBeInstanceOf(AbortSignal);
	});

	it('fails on a hash mismatch, naming the path only', async () => {
		const other = Buffer.from('<h1>{{ tampered }}</h1>'.slice(0, BYTES.length));
		const err = await failure(
			downloadDraftFile(draftFile(), async () => [], fetchAnswering(ok(other)) as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(errorToExitCode(err)).toBe(3);
		expect(err.message).toContain('templates/invoice/invoice.html');
		expect(err.message).not.toContain('files.example');
		expect(err.message).not.toContain('secret');
	});

	it('fails when the body is shorter than the listed size', async () => {
		const err = await failure(
			downloadDraftFile(
				draftFile(),
				async () => [],
				fetchAnswering(ok(BYTES.subarray(0, 3))) as typeof fetch
			)
		);
		expect(err).toBeInstanceOf(DownloadError);
	});

	it('stops reading once the body exceeds the listed size', async () => {
		let pulled = 0;
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(new Uint8Array(1024));
			},
		});
		const err = await failure(
			downloadDraftFile(draftFile(), async () => [], fetchAnswering(ok(endless)) as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(pulled).toBeLessThan(5);
	});

	it('fails on a non-403 error status without listing again', async () => {
		const relist = vi.fn(async () => [draftFile()]);
		const err = await failure(
			downloadDraftFile(draftFile(), relist, fetchAnswering(status(500)) as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(relist).not.toHaveBeenCalled();
	});

	it('fails when the request itself fails, without quoting the URL', async () => {
		const fetchFn = vi.fn(async () => {
			throw new TypeError('fetch failed https://files.example/first?X-Amz-Signature=secret');
		});
		const err = await failure(
			downloadDraftFile(draftFile(), async () => [], fetchFn as unknown as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(err.message).not.toContain('secret');
	});

	it('lists again once on 403 and retries with the new URL', async () => {
		const fresh = draftFile({ url: 'https://files.example/second' });
		const relist = vi.fn(async () => [fresh]);
		const fetchFn = fetchAnswering(status(403), ok());

		const bytes = await downloadDraftFile(draftFile(), relist, fetchFn as typeof fetch);

		expect(bytes.equals(BYTES)).toBe(true);
		expect(relist).toHaveBeenCalledTimes(1);
		expect(fetchFn.mock.calls[1]![0]).toBe('https://files.example/second');
	});

	it('fails on a second 403', async () => {
		const relist = vi.fn(async () => [draftFile({ url: 'https://files.example/second' })]);
		const err = await failure(
			downloadDraftFile(
				draftFile(),
				relist,
				fetchAnswering(status(403), status(403)) as typeof fetch
			)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(relist).toHaveBeenCalledTimes(1);
	});

	it('fails when the file changed between the two listings', async () => {
		const changed = Buffer.from('<h1>changed</h1>');
		const relist = vi.fn(async () => [
			draftFile({ url: 'https://files.example/second', size: changed.length, sha256: sha(changed) }),
		]);
		const fetchFn = fetchAnswering(status(403), ok(changed));
		const err = await failure(downloadDraftFile(draftFile(), relist, fetchFn as typeof fetch));
		expect(err).toBeInstanceOf(DownloadError);
		expect(fetchFn).toHaveBeenCalledTimes(1);
	});

	it('fails when the file is gone from the second listing', async () => {
		const err = await failure(
			downloadDraftFile(draftFile(), async () => [], fetchAnswering(status(403)) as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
	});
});
