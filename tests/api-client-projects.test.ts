import { describe, it, expect, afterEach, vi } from 'vitest';
import { createApiClient, type ApiClient } from '../src/api-client.js';

function mockFetchOnce(status: number, body: unknown): ReturnType<typeof vi.fn> {
	const response = new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
	const fn = vi.fn().mockResolvedValue(response);
	vi.stubGlobal('fetch', fn);
	return fn;
}

describe('api-client organization projects', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('listProjects encodes the organization id in the path', async () => {
		const fetchMock = mockFetchOnce(200, []);
		const client = createApiClient('https://api.poli.page');
		await client.listProjects('sess-tok', 'o/../../api/x?y=');
		expect(fetchMock.mock.calls[0][0]).toBe(
			'https://api.poli.page/api/organizations/o%2F..%2F..%2Fapi%2Fx%3Fy%3D/projects'
		);
	});

	it('createProject encodes the organization id in the path', async () => {
		const fetchMock = mockFetchOnce(200, { id: 'p' });
		const client = createApiClient('https://api.poli.page');
		await client.createProject('sess-tok', 'o/../../api/x?y=', { name: 'n', slug: 's' });
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe(
			'https://api.poli.page/api/organizations/o%2F..%2F..%2Fapi%2Fx%3Fy%3D/projects'
		);
		expect((init as RequestInit).method).toBe('POST');
	});

	it('listTeams GETs /teams', async () => {
		const teams = [
			{ id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427', name: 'Design', slug: 'design', isMember: true },
		];
		const fetchMock = mockFetchOnce(200, teams);
		const client = createApiClient('https://api.poli.page');
		await expect(client.listTeams('sess-tok', 'o/x')).resolves.toEqual(teams);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://api.poli.page/api/organizations/o%2Fx/teams');
		expect((init as RequestInit).method ?? 'GET').toBe('GET');
		expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer sess-tok' });
	});

	it('getOrganization GETs the organization', async () => {
		const org = { id: 'o', name: 'Acme', slug: 'acme', defaultLocale: 'fr-FR' };
		const fetchMock = mockFetchOnce(200, org);
		const client = createApiClient('https://api.poli.page');
		await expect(client.getOrganization('sess-tok', 'o/x')).resolves.toEqual(org);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://api.poli.page/api/organizations/o%2Fx');
		expect((init as RequestInit).method ?? 'GET').toBe('GET');
		expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bearer sess-tok' });
	});

	it('createProject sends access and teamId', async () => {
		const fetchMock = mockFetchOnce(201, { id: 'p', access: 'restricted' });
		const client = createApiClient('https://api.poli.page');
		const created = await client.createProject('sess-tok', 'org', {
			manifest: {},
			access: 'restricted',
			teamId: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
		});
		expect(created).toEqual({ id: 'p', access: 'restricted' });
		const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
		expect(body).toMatchObject({
			access: 'restricted',
			teamId: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
		});
	});

	it.each([
		['listProjects', (c: ApiClient) => c.listProjects('sess-tok', '..')],
		['createProject', (c: ApiClient) => c.createProject('sess-tok', '..', { name: 'n' })],
		['listTeams', (c: ApiClient) => c.listTeams('sess-tok', '..')],
		['getOrganization', (c: ApiClient) => c.getOrganization('sess-tok', '..')],
	])('%s refuses the dot segment without a request', async (_name, call) => {
		const fetchMock = mockFetchOnce(200, []);
		await expect(call(createApiClient('https://api.poli.page'))).rejects.toThrow(
			'Invalid organization ID.'
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
