import { describe, it, expect, afterEach, vi } from 'vitest';
import { ApiError, DraftConflictError, createApiClient } from '../src/api-client.js';

const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);

function mockFetchOnce(
	status: number,
	body: unknown,
	headers: Record<string, string> = { 'Content-Type': 'application/json' }
): ReturnType<typeof vi.fn> {
	const response = new Response(typeof body === 'string' ? body : JSON.stringify(body), {
		status,
		headers,
	});
	const fn = vi.fn().mockResolvedValue(response);
	vi.stubGlobal('fetch', fn);
	return fn;
}

describe('api-client patchFiles', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('PATCHes /api/organizations/:orgId/projects/:projectId/files with the delta payload', async () => {
		const fetchMock = mockFetchOnce(200, { syncedAt: '2026-05-06T10:00:00.000Z' });

		const client = createApiClient('https://api.poli.page');
		const result = await client.patchFiles('sess-tok', 'org_1', 'proj_1', {
			added: [{ path: 'templates/new/new.html', encoding: 'utf8', content: '<h1>new</h1>' }],
			modified: [{ path: 'assets/images/logo.png', encoding: 'base64', content: 'iVBORw==' }],
			deleted: ['templates/old/old.html'],
		});

		expect(result).toEqual({ syncedAt: '2026-05-06T10:00:00.000Z', files: [] });

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://api.poli.page/api/organizations/org_1/projects/proj_1/files');
		expect((init as RequestInit).method).toBe('PATCH');

		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers.Authorization).toBe('Bearer sess-tok');

		const body = JSON.parse((init as RequestInit).body as string);
		expect(body).toEqual({
			added: [{ path: 'templates/new/new.html', encoding: 'utf8', content: '<h1>new</h1>' }],
			modified: [{ path: 'assets/images/logo.png', encoding: 'base64', content: 'iVBORw==' }],
			deleted: ['templates/old/old.html'],
		});
	});

	it('sends empty arrays when the delta has no changes in a category', async () => {
		const fetchMock = mockFetchOnce(200, { syncedAt: '2026-05-06T10:00:00.000Z' });

		const client = createApiClient('https://api.poli.page');
		await client.patchFiles('sess-tok', 'org_1', 'proj_1', {
			added: [],
			modified: [{ path: 'templates/inv/inv.html', encoding: 'utf8', content: 'x' }],
			deleted: [],
		});

		const body = JSON.parse(
			(fetchMock.mock.calls[0][1] as RequestInit).body as string
		);
		expect(body.added).toEqual([]);
		expect(body.deleted).toEqual([]);
		expect(body.modified).toHaveLength(1);
	});
	// Both ids come from poli-page.json, which the user can edit.
	it('encodes the organization and project ids in the path', async () => {
		const fetchMock = mockFetchOnce(200, { syncedAt: '2026-05-06T10:00:00.000Z' });
		const client = createApiClient('https://api.poli.page');
		await client.patchFiles('sess-tok', 'o/../..', '../../../../api/anything?x=', {
			added: [],
			modified: [],
			deleted: [],
		});
		expect(fetchMock.mock.calls[0][0]).toBe(
			'https://api.poli.page/api/organizations/o%2F..%2F../projects/..%2F..%2F..%2F..%2Fapi%2Fanything%3Fx%3D/files'
		);
	});

	it.each([
		['..', 'proj_1', 'Invalid organization ID.'],
		['org_1', '..', 'Invalid project ID.'],
	])(
		'refuses the dot segment in (%s, %s) without a request',
		async (orgId, projectId, message) => {
			const fetchMock = mockFetchOnce(200, {});
			const client = createApiClient('https://api.poli.page');
			await expect(
				client.patchFiles('sess-tok', orgId, projectId, {
					added: [],
					modified: [],
					deleted: [],
				})
			).rejects.toThrow(message);
			expect(fetchMock).not.toHaveBeenCalled();
		}
	);

	it('patchFiles sends bases and object deletions', async () => {
		const fetchMock = mockFetchOnce(200, { syncedAt: '2026-05-06T10:00:00.000Z', files: [] });
		const client = createApiClient('https://api.poli.page');
		await client.patchFiles('sess-tok', 'org_1', 'proj_1', {
			added: [{ path: 'a.html', encoding: 'utf8', content: 'x', baseSha256: null }],
			modified: [{ path: 'b.html', encoding: 'utf8', content: 'y', baseSha256: H1 }],
			deleted: [{ path: 'c.html', baseSha256: H2 }],
		});
		const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
		expect(body.added[0].baseSha256).toBeNull();
		expect(body.modified[0].baseSha256).toBe(H1);
		expect(body.deleted).toEqual([{ path: 'c.html', baseSha256: H2 }]);
	});

	it('parses files from the answer', async () => {
		mockFetchOnce(200, {
			syncedAt: '2026-05-06T10:00:00.000Z',
			files: [{ path: 'a.html', sha256: H1 }],
		});
		const client = createApiClient('https://api.poli.page');
		const result = await client.patchFiles('s', 'org_1', 'proj_1', {
			added: [],
			modified: [],
			deleted: [],
		});
		expect(result.files).toEqual([{ path: 'a.html', sha256: H1 }]);
	});

	it('rejects a synced file with a malformed hash', async () => {
		mockFetchOnce(200, {
			syncedAt: '2026-05-06T10:00:00.000Z',
			files: [{ path: 'a.html', sha256: 'NOPE' }],
		});
		const client = createApiClient('https://api.poli.page');
		await expect(
			client.patchFiles('s', 'org_1', 'proj_1', { added: [], modified: [], deleted: [] })
		).rejects.toThrow(/unexpected/i);
	});

	it('throws DraftConflictError with conflicts on DRAFT_CONFLICT', async () => {
		mockFetchOnce(409, {
			error: 'DRAFT_CONFLICT',
			conflicts: [
				{ path: 'a.html', remoteSha256: H1 },
				{ path: 'gone.html', remoteSha256: null },
			],
			requestId: 'r1',
		});
		const client = createApiClient('https://api.poli.page');
		const err = await client
			.patchFiles('s', 'org_1', 'proj_1', { added: [], modified: [], deleted: [] })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(DraftConflictError);
		const conflict = err as DraftConflictError;
		expect(conflict.httpStatus).toBe(409);
		expect(conflict.exitCode).toBe(7);
		expect(conflict.conflicts).toEqual([
			{ path: 'a.html', remoteSha256: H1 },
			{ path: 'gone.html', remoteSha256: null },
		]);
	});

	it('reports a malformed conflict list as a clear error, not a conflict', async () => {
		mockFetchOnce(409, {
			error: 'DRAFT_CONFLICT',
			conflicts: [{ path: 'a.html', remoteSha256: 'short' }],
		});
		const client = createApiClient('https://api.poli.page');
		const err = await client
			.patchFiles('s', 'org_1', 'proj_1', { added: [], modified: [], deleted: [] })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(ApiError);
		expect(err).not.toBeInstanceOf(DraftConflictError);
		expect((err as Error).message).toMatch(/unexpected/i);
	});

	it('keeps other 409 codes as ordinary errors with the body attached', async () => {
		mockFetchOnce(409, { error: 'TRANSFER_IN_PROGRESS', requestId: 'r2' });
		const client = createApiClient('https://api.poli.page');
		const err = await client
			.patchFiles('s', 'org_1', 'proj_1', { added: [], modified: [], deleted: [] })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(ApiError);
		expect(err).not.toBeInstanceOf(DraftConflictError);
		expect((err as ApiError).code).toBe('TRANSFER_IN_PROGRESS');
		expect((err as ApiError).body).toEqual({ error: 'TRANSFER_IN_PROGRESS', requestId: 'r2' });
	});
});
