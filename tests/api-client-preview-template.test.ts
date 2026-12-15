import { describe, it, expect, afterEach, vi } from 'vitest';
import { ApiError, createApiClient } from '../src/api-client.js';

describe('api-client previewTemplate', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('POSTs /v1/preview with the credential and org, and returns the HTML and its page count', async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			new Response('<html>preview</html>', {
				status: 200,
				headers: {
					'Content-Type': 'text/html; charset=utf-8',
					'X-Document-Page-Count': '3',
				},
			})
		);
		vi.stubGlobal('fetch', fetchMock);

		const client = createApiClient('https://api.poli.page');
		const payload = {
			project: 'invoices',
			template: 'invoice',
			environment: 'live',
			data: { title: 'Hello' },
		};
		const result = await client.previewTemplate('Bearer sess-tok', 'org_1', payload);

		expect(result).toEqual({ html: '<html>preview</html>', pageCount: 3 });
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://api.poli.page/v1/preview');
		expect((init as RequestInit).method).toBe('POST');
		const headers = (init as RequestInit).headers as Record<string, string>;
		expect(headers.Authorization).toBe('Bearer sess-tok');
		expect(headers['X-Poli-Org-Id']).toBe('org_1');
		expect(headers['Content-Type']).toBe('application/json');
		expect(JSON.parse((init as RequestInit).body as string)).toEqual(payload);
	});

	it('sends no X-Poli-Org-Id with an API key', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(
				new Response('<html></html>', {
					status: 200,
					headers: { 'X-Document-Page-Count': '1' },
				})
			);
		vi.stubGlobal('fetch', fetchMock);

		await createApiClient('https://api.poli.page').previewTemplate(
			'Bearer pp_live_x',
			undefined,
			{ project: 'invoices', template: 'invoice', environment: 'live', data: {} }
		);

		const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<
			string,
			string
		>;
		expect(headers).not.toHaveProperty('X-Poli-Org-Id');
	});

	it.each([
		['missing', undefined],
		['not a number', 'abc'],
	])('reads a page count that is %s as 0', async (_label, header) => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response('<html></html>', {
					status: 200,
					headers: header === undefined ? {} : { 'X-Document-Page-Count': header },
				})
			)
		);
		const result = await createApiClient('https://api.poli.page').previewTemplate(
			'Bearer t',
			'org_1',
			{}
		);
		expect(result.pageCount).toBe(0);
	});

	it('surfaces PROJECT_NOT_IN_ENVIRONMENT as an ApiError', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(
					JSON.stringify({ error: 'PROJECT_NOT_IN_ENVIRONMENT', requestId: 'r' }),
					{
						status: 404,
						headers: { 'Content-Type': 'application/json' },
					}
				)
			)
		);
		const failure = createApiClient('https://api.poli.page').previewTemplate(
			'Bearer t',
			'org_1',
			{
				project: 'invoices',
				template: 'invoice',
				environment: 'staging',
				data: {},
			}
		);
		await expect(failure).rejects.toBeInstanceOf(ApiError);
		await expect(failure).rejects.toMatchObject({ code: 'PROJECT_NOT_IN_ENVIRONMENT' });
	});
});
