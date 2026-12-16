import { describe, it, expect, afterEach, vi } from 'vitest';
import { createApiClient } from '../src/api-client.js';

const H1 = 'a'.repeat(64);
const URL1 = 'https://files.example.com/o/a?sig=SECRET';
const EXPIRES = '2026-12-03T10:00:00.000Z';

function mockFetchOnce(status: number, body: unknown): ReturnType<typeof vi.fn> {
	const fn = vi.fn().mockResolvedValue(
		new Response(typeof body === 'string' ? body : JSON.stringify(body), {
			status,
			headers: { 'Content-Type': 'application/json' },
		})
	);
	vi.stubGlobal('fetch', fn);
	return fn;
}

const entry = (over: Record<string, unknown> = {}) => ({
	path: 'templates/a/a.html',
	size: 12,
	sha256: H1,
	url: URL1,
	expiresAt: EXPIRES,
	...over,
});

async function list(body: unknown, origin = 'https://api.poli.page') {
	mockFetchOnce(200, body);
	return createApiClient(origin).listDraftFiles('sess', 'org_1', 'proj_1');
}

describe('api-client listDraftFiles', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	it('listDraftFiles GETs …/files', async () => {
		const fetchMock = mockFetchOnce(200, { files: [entry()] });
		const files = await createApiClient('https://api.poli.page').listDraftFiles(
			'sess',
			'org_1',
			'proj_1'
		);
		expect(files).toEqual([entry()]);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe(
			'https://api.poli.page/api/organizations/org_1/projects/proj_1/files?include=extra'
		);
		expect((init as RequestInit).method ?? 'GET').toBe('GET');
		expect(((init as RequestInit).headers as Record<string, string>).Authorization).toBe(
			'Bearer sess'
		);
	});

	it('accepts an empty listing', async () => {
		expect(await list({ files: [] })).toEqual([]);
	});

	it.each([
		['a body that is not an object', 'null'],
		['no files array', {}],
		['a non-string path', { files: [entry({ path: 3 })] }],
		['a negative size', { files: [entry({ size: -1 })] }],
		['a fractional size', { files: [entry({ size: 1.5 })] }],
		['a size over 10 MiB', { files: [entry({ size: 10 * 1024 * 1024 + 1 })] }],
		['an uppercase hash', { files: [entry({ sha256: 'A'.repeat(64) })] }],
		['a short hash', { files: [entry({ sha256: 'abc' })] }],
		['an http url on a remote API', { files: [entry({ url: 'http://files.example.com/a' })] }],
		['a non-url', { files: [entry({ url: 'not a url' })] }],
		['a file: url', { files: [entry({ url: 'file:///etc/passwd' })] }],
		['a missing expiresAt', { files: [entry({ expiresAt: undefined })] }],
	])('rejects %s', async (_label, body) => {
		await expect(list(body)).rejects.toThrow(/unexpected/i);
	});

	it('does not put the presigned url in the error message', async () => {
		const err = await list({ files: [entry({ size: -1 })] }).catch((e: unknown) => e);
		expect((err as Error).message).not.toContain('SECRET');
		expect((err as Error).message).not.toContain('sig=');
	});

	it('accepts http urls only when the API origin is localhost', async () => {
		vi.stubEnv('POLI_ALLOW_INSECURE_API', '1');
		const local = entry({ url: 'http://localhost:9000/o/a?sig=x' });
		expect(await list({ files: [local] }, 'http://localhost:3000')).toEqual([local]);
	});
});

describe('api-client staged uploads', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const declared = [
		{ path: 'assets/images/a.png', sha256: H1, size: 3 },
		{ path: 'assets/images/b.png', sha256: H1, size: 3 },
	];
	const answer = (over: Record<string, unknown> = {}) => ({
		uploadId: 'up-1',
		urlsExpireAt: EXPIRES,
		files: [{ path: 'assets/images/a.png', url: URL1, headers: { 'Content-Length': '3' } }],
		reused: ['assets/images/b.png'],
		...over,
	});

	it('prepares a draft upload on the project route', async () => {
		const fetchMock = mockFetchOnce(200, answer());
		const upload = await createApiClient('https://api.poli.page').prepareDraftUpload(
			'sess',
			'org_1',
			'proj_1',
			declared
		);
		expect(upload).toEqual({
			uploadId: 'up-1',
			files: [{ path: 'assets/images/a.png', url: URL1, headers: { 'Content-Length': '3' } }],
			reused: ['assets/images/b.png'],
		});
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe('https://api.poli.page/api/organizations/org_1/projects/proj_1/uploads');
		expect(JSON.parse((init as RequestInit).body as string)).toEqual({
			target: { kind: 'draft' },
			files: declared,
		});
	});

	it('prepares a publish upload on the /v1 route, with the org header for a session', async () => {
		const fetchMock = mockFetchOnce(200, answer());
		await createApiClient('https://api.poli.page').preparePublishUpload(
			'Bearer sess',
			'org_1',
			'invoices',
			'live',
			declared
		);
		const [url, init] = fetchMock.mock.calls[0]!;
		expect(url).toBe('https://api.poli.page/v1/projects/invoices/uploads');
		expect(((init as RequestInit).headers as Record<string, string>)['X-Poli-Org-Id']).toBe(
			'org_1'
		);
		expect(JSON.parse((init as RequestInit).body as string).target).toEqual({
			kind: 'publish',
			environment: 'live',
		});
	});

	it.each([
		['a declared file with no URL and not reused', answer({ reused: [] })],
		['an undeclared path', answer({ files: [{ path: 'x.png', url: URL1, headers: {} }] })],
		[
			'an http URL',
			answer({
				files: [{ path: 'assets/images/a.png', url: 'http://s3.test/a', headers: {} }],
			}),
		],
		['no uploadId', answer({ uploadId: '' })],
	])('refuses %s, without quoting the URL', async (_label, body) => {
		mockFetchOnce(200, body);
		const err = await createApiClient('https://api.poli.page')
			.prepareDraftUpload('sess', 'org_1', 'proj_1', declared)
			.catch((e: Error) => e);
		expect(err.message).toMatch(/unexpected data/);
		expect(err.message).not.toContain('SECRET');
	});

	it('words PROJECT_TOO_LARGE with the sizes, and exits 2 on it and on FILE_TOO_LARGE', async () => {
		const { errorToExitCode } = await import('../src/exit-codes.js');
		mockFetchOnce(400, {
			error: 'PROJECT_TOO_LARGE',
			maxBytes: 250 * 1024 * 1024,
			totalBytes: 312 * 1024 * 1024,
		});
		const big = await createApiClient('https://api.poli.page')
			.prepareDraftUpload('sess', 'org_1', 'proj_1', declared)
			.catch((e: Error) => e);
		expect(big.message).toBe(
			'This project would be 312 MiB, over the 250 MiB your plan allows. Remove or shrink files, or leave them out with .gitignore.'
		);
		expect(errorToExitCode(big)).toBe(2);

		mockFetchOnce(400, {
			error: 'FILE_TOO_LARGE',
			detail: 'assets/images/a.png is over 10 MiB',
		});
		const file = await createApiClient('https://api.poli.page')
			.prepareDraftUpload('sess', 'org_1', 'proj_1', declared)
			.catch((e: Error) => e);
		expect(errorToExitCode(file)).toBe(2);
	});
});
