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
		expect(url).toBe('https://api.poli.page/api/organizations/org_1/projects/proj_1/files');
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
		['a size over 5 MiB', { files: [entry({ size: 5 * 1024 * 1024 + 1 })] }],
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
