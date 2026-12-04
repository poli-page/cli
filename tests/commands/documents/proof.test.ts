import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeDocumentsProof, printProof } from '../../../src/commands/documents/proof.js';
import { writeCredentials } from '../../../src/credentials.js';
import {
	ApiError,
	DocumentNotFoundError,
	ProofNotAvailableError,
	type DocumentProofResult,
} from '../../../src/api-client.js';
import { errorToExitCode } from '../../../src/exit-codes.js';
import { MANIFEST_FILENAME } from '../../../src/constants.js';
import { createFakeApiClient } from '../../helpers/fake-api-client.js';
import { testApiKey } from '../../helpers/api-key.js';

const PDF_SHA = 'a'.repeat(64);
const DATA_SHA = 'b'.repeat(64);
const BUNDLE = `sha256:${'c'.repeat(64)}`;

function fakeProof(): DocumentProofResult {
	return {
		proof: {
			iss: 'https://api.poli.page',
			iat: 1796380000,
			type: 'poli-page.document-proof',
			version: 1,
			document: {
				id: 'doc_abc',
				organizationId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
				projectId: '8274f64d-4ea2-4f96-b596-5727a7b17268',
				projectSlug: 'invoices',
				templateSlug: 'invoice',
				environment: 'live',
				createdAt: '2026-12-04T10:00:00.000Z',
				pageCount: 2,
				sizeBytes: 18432,
				format: 'A4',
				state: 'available',
			},
			hashes: { pdfSha256: PDF_SHA, dataSha256: DATA_SHA, bundleHash: BUNDLE },
			engineVersion: '1.4.0',
		},
		jws: 'aaa.bbb.ccc',
	};
}

const plain = (s: string): string => s;
const chalk = {
	green: plain,
	cyan: plain,
	yellow: plain,
	red: plain,
	gray: plain,
	bold: plain,
	dim: plain,
};

describe('executeDocumentsProof', () => {
	let tempDir: string;
	let fakeHome: string;
	let savedEnv: string | undefined;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), 'poli-docs-proof-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-docs-proof-home-'));
		savedEnv = process.env.POLI_PAGE_API_KEY;
		delete process.env.POLI_PAGE_API_KEY;
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
		if (savedEnv === undefined) {
			delete process.env.POLI_PAGE_API_KEY;
		} else {
			process.env.POLI_PAGE_API_KEY = savedEnv;
		}
	});

	it('returns the proof when authenticated via api-key (no manifest)', async () => {
		process.env.POLI_PAGE_API_KEY = testApiKey('live');
		let captured: unknown;
		const client = createFakeApiClient({
			documentProof: async (authorization, orgIdHeader, id) => {
				captured = { authorization, orgIdHeader, id };
				return fakeProof();
			},
		});

		const result = await executeDocumentsProof('doc_abc', {
			cwd: tempDir,
			homeDir: fakeHome,
			apiClient: client,
		});

		expect(result).toEqual(fakeProof());
		expect(captured).toEqual({
			authorization: `Bearer ${testApiKey('live')}`,
			orgIdHeader: undefined,
			id: 'doc_abc',
		});
	});

	it('sends X-Poli-Org-Id from the manifest in session mode', async () => {
		await writeFile(
			join(tempDir, MANIFEST_FILENAME),
			JSON.stringify({
				project: { name: 'demo' },
				cloud: {
					orgSlug: 'acme',
					orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
					projectSlug: 'invoices',
					projectId: '8274f64d-4ea2-4f96-b596-5727a7b17268',
				},
				templates: [],
			})
		);
		await writeCredentials(
			{ session: 'sess-tok', user: { id: 'u', name: 'X', email: 'x@x.com' }, orgs: { acme: {} } },
			fakeHome
		);
		let captured: unknown;
		const client = createFakeApiClient({
			documentProof: async (authorization, orgIdHeader) => {
				captured = { authorization, orgIdHeader };
				return fakeProof();
			},
		});

		await executeDocumentsProof('doc_abc', { cwd: tempDir, homeDir: fakeHome, apiClient: client });

		expect(captured).toEqual({
			authorization: 'Bearer sess-tok',
			orgIdHeader: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
		});
	});

	it('asks for a linked project or an API key when a session has no link', async () => {
		await writeCredentials(
			{ session: 'sess-tok', user: { id: 'u', name: 'X', email: 'x@x.com' }, orgs: {} },
			fakeHome
		);
		await expect(
			executeDocumentsProof('doc_abc', {
				cwd: tempDir,
				homeDir: fakeHome,
				apiClient: createFakeApiClient({}),
			})
		).rejects.toThrow(/linked project|POLI_PAGE_API_KEY/i);
	});

	it('writes the JWS alone, with no trailing newline, to -o', async () => {
		process.env.POLI_PAGE_API_KEY = testApiKey('live');
		const result = await executeDocumentsProof('doc_abc', {
			cwd: tempDir,
			homeDir: fakeHome,
			apiClient: createFakeApiClient({ documentProof: async () => fakeProof() }),
			output: 'out/proof.jws',
		});

		expect(result.path).toBe(join(tempDir, 'out', 'proof.jws'));
		expect(await readFile(join(tempDir, 'out', 'proof.jws'), 'utf-8')).toBe('aaa.bbb.ccc');
	});

	it('returns no path without -o', async () => {
		process.env.POLI_PAGE_API_KEY = testApiKey('live');
		const result = await executeDocumentsProof('doc_abc', {
			cwd: tempDir,
			homeDir: fakeHome,
			apiClient: createFakeApiClient({ documentProof: async () => fakeProof() }),
		});
		expect(result.path).toBeUndefined();
	});

	it('says why a document has no proof, and exits 2', async () => {
		process.env.POLI_PAGE_API_KEY = testApiKey('live');
		const err = await executeDocumentsProof('doc_old', {
			cwd: tempDir,
			homeDir: fakeHome,
			apiClient: createFakeApiClient({
				documentProof: async () => {
					throw new ProofNotAvailableError('404 PROOF_NOT_AVAILABLE');
				},
			}),
		}).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(ProofNotAvailableError);
		expect((err as Error).message).toBe(
			'This document has no integrity proof: it was generated before hashes were recorded.'
		);
		expect(errorToExitCode(err)).toBe(2);
	});

	it('says to try again when the proof cannot be signed, and exits 3', async () => {
		process.env.POLI_PAGE_API_KEY = testApiKey('live');
		const err = await executeDocumentsProof('doc_abc', {
			cwd: tempDir,
			homeDir: fakeHome,
			apiClient: createFakeApiClient({
				documentProof: async () => {
					throw new ApiError('PROOF_SIGNING_UNAVAILABLE', 503, '503 PROOF_SIGNING_UNAVAILABLE', 5);
				},
			}),
		}).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(ApiError);
		expect((err as ApiError).code).toBe('PROOF_SIGNING_UNAVAILABLE');
		expect((err as ApiError).httpStatus).toBe(503);
		expect((err as Error).message).toBe(
			'The proof could not be signed right now. Try again in a few seconds.'
		);
		expect(errorToExitCode(err)).toBe(3);
	});

	it('propagates DocumentNotFoundError', async () => {
		process.env.POLI_PAGE_API_KEY = testApiKey('live');
		await expect(
			executeDocumentsProof('doc_missing', {
				cwd: tempDir,
				homeDir: fakeHome,
				apiClient: createFakeApiClient({
					documentProof: async () => {
						throw new DocumentNotFoundError('Document not found');
					},
				}),
			})
		).rejects.toBeInstanceOf(DocumentNotFoundError);
	});
});

describe('printProof', () => {
	let lines: string[];

	beforeEach(() => {
		lines = [];
		vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
			lines.push(String(line ?? ''));
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('prints the document, its state and its hashes', () => {
		printProof(fakeProof(), chalk);

		expect(lines).toEqual([
			'✓ Proof of document doc_abc',
			'  State:       available',
			`  Generated:   ${new Date('2026-12-04T10:00:00.000Z').toLocaleString()}`,
			'  Pages:       2',
			'  Size:        18.0 KB',
			`  PDF SHA-256: ${PDF_SHA}`,
			`  Data hash:   ${DATA_SHA}`,
			`  Bundle hash: ${BUNDLE}`,
			'  Engine:      1.4.0',
		]);
	});

	it('prints (not recorded) for a null data hash, bundle hash and engine version', () => {
		const result = fakeProof();
		result.proof.hashes.dataSha256 = null;
		result.proof.hashes.bundleHash = null;
		result.proof.engineVersion = null;

		printProof(result, chalk);

		expect(lines).toContain('  Data hash:   (not recorded)');
		expect(lines).toContain('  Bundle hash: (not recorded)');
		expect(lines).toContain('  Engine:      (not recorded)');
	});

	it('says where the JWS was written', () => {
		printProof({ ...fakeProof(), path: '/tmp/proof.jws' }, chalk);
		expect(lines.at(-1)).toBe('  JWS written to /tmp/proof.jws');
	});

	it('keeps text from the API on one line', () => {
		const result = fakeProof();
		result.proof.document.id = 'doc\nabc';
		result.proof.engineVersion = '1.4.0\n\u001b[2Jwiped';
		result.proof.hashes.bundleHash = 'sha256:x\ny';

		printProof(result, chalk);

		expect(lines).toHaveLength(9);
		for (const line of lines) {
			expect(line).not.toMatch(/[\n\u001b]/);
		}
	});
});
