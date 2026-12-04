import { describe, it, expect, afterEach, vi } from 'vitest';
import { ApiError, createApiClient, ProofNotAvailableError } from '../src/api-client.js';

function mockFetchOnce(status: number, body: unknown): ReturnType<typeof vi.fn> {
	const fn = vi.fn().mockResolvedValue(
		new Response(JSON.stringify(body), {
			status,
			headers: { 'Content-Type': 'application/json' },
		})
	);
	vi.stubGlobal('fetch', fn);
	return fn;
}

const PDF_SHA = 'a'.repeat(64);
const DATA_SHA = 'b'.repeat(64);

function validProof() {
	return {
		proof: {
			iss: 'https://api.poli.page',
			iat: 1796380000,
			type: 'poli-page.document-proof',
			version: 1,
			document: {
				id: 'doc_abc',
				organizationId: 'org_1',
				projectId: 'proj_1',
				projectSlug: 'invoices',
				templateSlug: 'invoice',
				environment: 'live',
				createdAt: '2026-12-04T10:00:00.000Z',
				pageCount: 2,
				sizeBytes: 18432,
				format: 'A4',
				state: 'available',
			},
			hashes: {
				pdfSha256: PDF_SHA,
				dataSha256: DATA_SHA,
				bundleHash: `sha256:${'c'.repeat(64)}`,
			},
			engineVersion: '1.4.0',
		},
		jws: 'aaa.bbb.ccc',
	};
}

/** `validProof()` with one change applied. */
function proofWith(change: (body: ReturnType<typeof validProof>) => void): unknown {
	const body = validProof();
	change(body);
	return body;
}

const validMatch = {
	documentId: 'doc_abc',
	projectSlug: 'invoices',
	templateSlug: 'invoice',
	environment: 'live',
	createdAt: '2026-12-04T10:00:00.000Z',
	state: 'available',
};

describe('api-client integrity', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	describe('documentProof', () => {
		it('GETs /v1/documents/:id/proof and returns the proof and its JWS', async () => {
			const fetchMock = mockFetchOnce(200, validProof());

			const client = createApiClient('https://api.poli.page');
			const result = await client.documentProof('Bearer pp_live_x', 'org_1', 'doc_abc');

			expect(result).toEqual(validProof());
			const [url, init] = fetchMock.mock.calls[0];
			expect(url).toBe('https://api.poli.page/v1/documents/doc_abc/proof');
			expect((init as RequestInit).method).toBe('GET');
			const headers = (init as RequestInit).headers as Record<string, string>;
			expect(headers.Authorization).toBe('Bearer pp_live_x');
			expect(headers['X-Poli-Org-Id']).toBe('org_1');
		});

		it('omits X-Poli-Org-Id when orgIdHeader is undefined', async () => {
			const fetchMock = mockFetchOnce(200, validProof());
			await createApiClient('https://api.poli.page').documentProof(
				'Bearer pp_live_x',
				undefined,
				'doc_abc'
			);
			const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<
				string,
				string
			>;
			expect(headers['X-Poli-Org-Id']).toBeUndefined();
		});

		it('keeps a field it does not know, so --json is verbatim', async () => {
			const body = proofWith((b) => {
				(b.proof as Record<string, unknown>).seal = 'x';
			});
			mockFetchOnce(200, body);
			const result = await createApiClient('https://api.poli.page').documentProof(
				'Bearer x',
				undefined,
				'doc_abc'
			);
			expect(result).toEqual(body);
		});

		it('accepts a null data hash, bundle hash and engine version', async () => {
			const body = proofWith((b) => {
				(b.proof.hashes as Record<string, unknown>).dataSha256 = null;
				(b.proof.hashes as Record<string, unknown>).bundleHash = null;
				(b.proof as Record<string, unknown>).engineVersion = null;
			});
			mockFetchOnce(200, body);
			const result = await createApiClient('https://api.poli.page').documentProof(
				'Bearer x',
				undefined,
				'doc_abc'
			);
			expect(result.proof.hashes.dataSha256).toBeNull();
			expect(result.proof.hashes.bundleHash).toBeNull();
			expect(result.proof.engineVersion).toBeNull();
		});

		it.each<[string, unknown]>([
			['a jws that is not compact', proofWith((b) => (b.jws = 'not-a-jws SECRET'))],
			['no jws', proofWith((b) => delete (b as Record<string, unknown>).jws)],
			['no proof', { jws: 'aaa.bbb.ccc', SECRET: 1 }],
			['a body that is not an object', 'SECRET'],
			['a PDF hash that is not hex', proofWith((b) => (b.proof.hashes.pdfSha256 = 'SECRET'))],
			['a data hash that is not hex', proofWith((b) => (b.proof.hashes.dataSha256 = 'SECRET'))],
			[
				'a bundle hash that is not a string',
				proofWith((b) => ((b.proof.hashes as Record<string, unknown>).bundleHash = 3)),
			],
			['an unknown state', proofWith((b) => (b.proof.document.state = 'SECRET'))],
			[
				'a page count that is not a number',
				proofWith((b) => ((b.proof.document as Record<string, unknown>).pageCount = '2')),
			],
			[
				'no document id',
				proofWith((b) => delete (b.proof.document as Record<string, unknown>).id),
			],
			[
				'an engine version that is not a string',
				proofWith((b) => ((b.proof as Record<string, unknown>).engineVersion = 3)),
			],
		])('refuses %s without quoting the body', async (_name, body) => {
			mockFetchOnce(200, body);
			const err = await createApiClient('https://api.poli.page')
				.documentProof('Bearer x', undefined, 'doc_abc')
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(ApiError);
			expect((err as ApiError).code).toBe('INVALID_RESPONSE');
			expect((err as ApiError).message).not.toContain('SECRET');
		});

		it.each(['.', '..'])('refuses the id %j without calling the API', async (id) => {
			const fetchMock = mockFetchOnce(200, validProof());
			await expect(
				createApiClient('https://api.poli.page').documentProof('Bearer x', undefined, id)
			).rejects.toThrow('Invalid document ID.');
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it('encodes the id in the URL path', async () => {
			const fetchMock = mockFetchOnce(200, validProof());
			await createApiClient('https://api.poli.page').documentProof(
				'Bearer x',
				undefined,
				'doc/with/slash'
			);
			expect(fetchMock.mock.calls[0][0]).toBe(
				'https://api.poli.page/v1/documents/doc%2Fwith%2Fslash/proof'
			);
		});

		it('maps 404 PROOF_NOT_AVAILABLE to ProofNotAvailableError', async () => {
			mockFetchOnce(404, { error: 'PROOF_NOT_AVAILABLE', requestId: 'r' });
			const err = await createApiClient('https://api.poli.page')
				.documentProof('Bearer x', undefined, 'doc_abc')
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(ProofNotAvailableError);
			expect((err as ApiError).httpStatus).toBe(404);
		});
	});

	describe('verifyIntegrity', () => {
		it('POSTs the hash to /v1/integrity/verify and returns the matches', async () => {
			const fetchMock = mockFetchOnce(200, { matches: [validMatch] });

			const client = createApiClient('https://api.poli.page');
			const result = await client.verifyIntegrity('Bearer pp_live_x', 'org_1', PDF_SHA);

			expect(result).toEqual([validMatch]);
			const [url, init] = fetchMock.mock.calls[0];
			expect(url).toBe('https://api.poli.page/v1/integrity/verify');
			expect((init as RequestInit).method).toBe('POST');
			expect(JSON.parse((init as RequestInit).body as string)).toEqual({ sha256: PDF_SHA });
			const headers = (init as RequestInit).headers as Record<string, string>;
			expect(headers.Authorization).toBe('Bearer pp_live_x');
			expect(headers['X-Poli-Org-Id']).toBe('org_1');
		});

		it('returns no match for an unknown hash', async () => {
			mockFetchOnce(200, { matches: [] });
			expect(
				await createApiClient('https://api.poli.page').verifyIntegrity(
					'Bearer x',
					undefined,
					PDF_SHA
				)
			).toEqual([]);
		});

		it('accepts a match with no project and no template', async () => {
			const match = { ...validMatch, projectSlug: null, templateSlug: null, state: 'deleted' };
			mockFetchOnce(200, { matches: [match] });
			expect(
				await createApiClient('https://api.poli.page').verifyIntegrity(
					'Bearer x',
					undefined,
					PDF_SHA
				)
			).toEqual([match]);
		});

		it.each<[string, unknown]>([
			['matches that is not an array', { matches: 'SECRET' }],
			['no matches', { SECRET: 1 }],
			['an unknown state', { matches: [{ ...validMatch, state: 'SECRET' }] }],
			['a match with no document id', { matches: [{ ...validMatch, documentId: undefined }] }],
			['a project slug that is not a string', { matches: [{ ...validMatch, projectSlug: 3 }] }],
			['a match that is not an object', { matches: ['SECRET'] }],
		])('refuses %s without quoting the body', async (_name, body) => {
			mockFetchOnce(200, body);
			const err = await createApiClient('https://api.poli.page')
				.verifyIntegrity('Bearer x', undefined, PDF_SHA)
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(ApiError);
			expect((err as ApiError).code).toBe('INVALID_RESPONSE');
			expect((err as ApiError).message).not.toContain('SECRET');
		});
	});
});
