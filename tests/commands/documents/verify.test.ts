import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	executeDocumentsVerify,
	formatVerifyJson,
	printVerify,
	verifyExitCode,
	type DocumentsVerifyResult,
} from '../../../src/commands/documents/verify.js';
import { createProgram } from '../../../src/program.js';
import { writeCredentials } from '../../../src/credentials.js';
import {
	ApiError,
	type DocumentProofResult,
	type IntegrityMatch,
} from '../../../src/api-client.js';
import { errorToExitCode, UsageError } from '../../../src/exit-codes.js';
import { dataSha256 } from '../../../src/integrity/canonical-json.js';
import { MANIFEST_FILENAME } from '../../../src/constants.js';
import { createFakeApiClient } from '../../helpers/fake-api-client.js';
import { testApiKey } from '../../helpers/api-key.js';

const PDF_BYTES = Buffer.from('%PDF-1.7 not a real pdf, only its bytes matter');
const PDF_SHA = createHash('sha256').update(PDF_BYTES).digest('hex');
const OTHER_SHA = 'f'.repeat(64);

function match(documentId: string, extra: Partial<IntegrityMatch> = {}): IntegrityMatch {
	return {
		documentId,
		projectSlug: 'invoices',
		templateSlug: 'invoice',
		environment: 'live',
		createdAt: '2026-12-04T10:00:00.000Z',
		state: 'available',
		...extra,
	};
}

function proofOf(documentId: string, recorded: string | null): DocumentProofResult {
	return {
		proof: {
			iss: 'https://api.poli.page',
			iat: 1796380000,
			type: 'poli-page.document-proof',
			version: 1,
			document: {
				id: documentId,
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
			hashes: { pdfSha256: PDF_SHA, dataSha256: recorded, bundleHash: null },
			engineVersion: null,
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

describe('executeDocumentsVerify', () => {
	let tempDir: string;
	let fakeHome: string;
	let savedEnv: string | undefined;
	let pdf: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), 'poli-docs-verify-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-docs-verify-home-'));
		savedEnv = process.env.POLI_PAGE_API_KEY;
		process.env.POLI_PAGE_API_KEY = testApiKey('live');
		pdf = join(tempDir, 'invoice.pdf');
		await writeFile(pdf, PDF_BYTES);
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

	const run = (
		overrides: Parameters<typeof createFakeApiClient>[0],
		options: { file?: string; data?: string } = {}
	) =>
		executeDocumentsVerify(options.file ?? 'invoice.pdf', {
			cwd: tempDir,
			homeDir: fakeHome,
			apiClient: createFakeApiClient(overrides),
			data: options.data,
		});

	it('sends the SHA-256 of the file, never the file, and returns the matches', async () => {
		let captured: unknown;
		const result = await run({
			verifyIntegrity: async (authorization, orgIdHeader, sha256) => {
				captured = { authorization, orgIdHeader, sha256 };
				return [match('doc_1')];
			},
		});

		expect(captured).toEqual({
			authorization: `Bearer ${testApiKey('live')}`,
			orgIdHeader: undefined,
			sha256: PDF_SHA,
		});
		// No proof is fetched without --data: the fake rejects any call not stubbed.
		expect(result).toEqual({ sha256: PDF_SHA, matches: [match('doc_1')] });
		expect(verifyExitCode(result)).toBe(0);
	});

	it('exits 1 when no document has this content', async () => {
		const result = await run({ verifyIntegrity: async () => [] });
		expect(result).toEqual({ sha256: PDF_SHA, matches: [] });
		expect(verifyExitCode(result)).toBe(1);
	});

	it('sends X-Poli-Org-Id from the manifest in session mode, to both calls', async () => {
		delete process.env.POLI_PAGE_API_KEY;
		const orgId = '0e89d99e-1516-4b48-baa1-f49e660ad1c1';
		await writeFile(
			join(tempDir, MANIFEST_FILENAME),
			JSON.stringify({
				project: { name: 'demo' },
				cloud: {
					orgSlug: 'acme',
					orgId,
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
		await writeFile(join(tempDir, 'data.json'), '{"a":1}');
		const seen: unknown[] = [];

		await run(
			{
				verifyIntegrity: async (authorization, orgIdHeader) => {
					seen.push([authorization, orgIdHeader]);
					return [match('doc_1')];
				},
				documentProof: async (authorization, orgIdHeader, id) => {
					seen.push([authorization, orgIdHeader]);
					return proofOf(id, dataSha256({ a: 1 }));
				},
			},
			{ data: 'data.json' }
		);

		expect(seen).toEqual([
			['Bearer sess-tok', orgId],
			['Bearer sess-tok', orgId],
		]);
	});

	describe('--data', () => {
		it('matches data whatever its key order and spacing', async () => {
			await writeFile(join(tempDir, 'data.json'), '{ "b": 1,\n  "a": 2 }\n');
			const recorded = dataSha256({ a: 2, b: 1 });

			const result = await run(
				{
					verifyIntegrity: async () => [match('doc_1')],
					documentProof: async (_a, _o, id) => proofOf(id, recorded),
				},
				{ data: 'data.json' }
			);

			expect(result).toEqual({
				sha256: PDF_SHA,
				dataSha256: recorded,
				matches: [{ ...match('doc_1'), dataMatches: true, recordedDataSha256: recorded }],
			});
			expect(verifyExitCode(result)).toBe(0);
		});

		it('exits 1 when the recorded data hash differs', async () => {
			await writeFile(join(tempDir, 'data.json'), '{"a":1}');
			const result = await run(
				{
					verifyIntegrity: async () => [match('doc_1')],
					documentProof: async (_a, _o, id) => proofOf(id, OTHER_SHA),
				},
				{ data: 'data.json' }
			);

			expect(result.matches[0]).toMatchObject({
				dataMatches: false,
				recordedDataSha256: OTHER_SHA,
			});
			expect(result.mockFileHint).toBeFalsy();
			expect(verifyExitCode(result)).toBe(1);
		});

		it('exits 1 when no data hash was recorded', async () => {
			await writeFile(join(tempDir, 'data.json'), '{"a":1}');
			const result = await run(
				{
					verifyIntegrity: async () => [match('doc_1')],
					documentProof: async (_a, _o, id) => proofOf(id, null),
				},
				{ data: 'data.json' }
			);

			expect(result.matches[0]).toMatchObject({ dataMatches: false, recordedDataSha256: null });
			expect(verifyExitCode(result)).toBe(1);
		});

		it('fetches one proof per match and exits 1 when any differs', async () => {
			await writeFile(join(tempDir, 'data.json'), '{"a":1}');
			const good = dataSha256({ a: 1 });
			const asked: string[] = [];

			const result = await run(
				{
					verifyIntegrity: async () => [match('doc_1'), match('doc_2')],
					documentProof: async (_a, _o, id) => {
						asked.push(id);
						return proofOf(id, id === 'doc_1' ? good : OTHER_SHA);
					},
				},
				{ data: 'data.json' }
			);

			expect(asked).toEqual(['doc_1', 'doc_2']);
			expect(result.matches.map((m) => m.dataMatches)).toEqual([true, false]);
			expect(verifyExitCode(result)).toBe(1);
		});

		it('fetches no proof and exits 1 when there is no match', async () => {
			await writeFile(join(tempDir, 'data.json'), '{"a":1}');
			const result = await run({ verifyIntegrity: async () => [] }, { data: 'data.json' });
			expect(result).toEqual({ sha256: PDF_SHA, dataSha256: dataSha256({ a: 1 }), matches: [] });
			expect(verifyExitCode(result)).toBe(1);
		});

		it('hints at a mock file when the data differs and the file wraps its data', async () => {
			await writeFile(join(tempDir, 'mock.json'), '{"locale":"fr","data":{"a":1}}');
			const result = await run(
				{
					verifyIntegrity: async () => [match('doc_1')],
					// What `poli render -d mock.json` sent: the inner object.
					documentProof: async (_a, _o, id) => proofOf(id, dataSha256({ a: 1 })),
				},
				{ data: 'mock.json' }
			);

			expect(result.matches[0].dataMatches).toBe(false);
			expect(result.mockFileHint).toBe(true);
			expect(formatVerifyJson(result)).not.toHaveProperty('mockFileHint');
			expect(verifyExitCode(result)).toBe(1);
		});

		it('gives no hint when the data hash was not recorded: nothing differs', async () => {
			await writeFile(join(tempDir, 'mock.json'), '{"locale":"fr","data":{"a":1}}');
			const result = await run(
				{
					verifyIntegrity: async () => [match('doc_1')],
					documentProof: async (_a, _o, id) => proofOf(id, null),
				},
				{ data: 'mock.json' }
			);

			expect(result.matches[0].dataMatches).toBe(false);
			expect(result.mockFileHint).toBeFalsy();
		});

		it('gives no hint when a file that wraps its data matches as it is', async () => {
			const text = '{"locale":"fr","data":{"a":1}}';
			await writeFile(join(tempDir, 'wrapped.json'), text);
			const result = await run(
				{
					verifyIntegrity: async () => [match('doc_1')],
					documentProof: async (_a, _o, id) => proofOf(id, dataSha256(JSON.parse(text))),
				},
				{ data: 'wrapped.json' }
			);

			expect(result.matches[0].dataMatches).toBe(true);
			expect(result.mockFileHint).toBeFalsy();
		});

		it.each<[string, string | null, RegExp]>([
			['a missing data file', null, /Cannot read data\.json/],
			['a data file that is not JSON', '{not json', /data\.json is not valid JSON/],
			[
				'a data file with a lone surrogate',
				'{"a":"\\ud800"}',
				/data\.json has no canonical form/,
			],
		])('refuses %s with exit 2, before any API call', async (_name, content, message) => {
			if (content !== null) await writeFile(join(tempDir, 'data.json'), content);
			const err = await run({}, { data: 'data.json' }).catch((e: unknown) => e);

			expect(err).toBeInstanceOf(UsageError);
			expect((err as Error).message).toMatch(message);
			// An API call would have rejected with `unexpected API call`.
			expect((err as Error).message).not.toMatch(/unexpected API call/);
			expect(errorToExitCode(err)).toBe(2);
		});

		it('fails as a whole, exit 3, when a proof cannot be fetched', async () => {
			await writeFile(join(tempDir, 'data.json'), '{"a":1}');
			const err = await run(
				{
					verifyIntegrity: async () => [match('doc_1'), match('doc_2')],
					documentProof: async (_a, _o, id) => {
						if (id === 'doc_2') {
							throw new ApiError('PROOF_SIGNING_UNAVAILABLE', 503, '503', 5);
						}
						return proofOf(id, dataSha256({ a: 1 }));
					},
				},
				{ data: 'data.json' }
			).catch((e: unknown) => e);

			expect(err).toBeInstanceOf(ApiError);
			expect((err as Error).message).toBe(
				'The proof could not be signed right now. Try again in a few seconds.'
			);
			expect(errorToExitCode(err)).toBe(3);
		});
	});

	it.each<[string, string]>([
		['a missing file', 'nope.pdf'],
		['a directory', 'folder'],
	])('refuses %s with exit 2, before any API call', async (_name, file) => {
		await mkdir(join(tempDir, 'folder'));
		const err = await run({}, { file }).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(UsageError);
		expect((err as Error).message).toMatch(new RegExp(`^Cannot read ${file}: `));
		expect(errorToExitCode(err)).toBe(2);
	});

	it('refuses before reading credentials when the file is unreadable', async () => {
		delete process.env.POLI_PAGE_API_KEY;
		await expect(run({}, { file: 'nope.pdf' })).rejects.toBeInstanceOf(UsageError);
	});
});

// The command as `poli` runs it: exit 1 is a verdict ("no such document"), so
// a failure to ask must never produce it.
describe('poli documents verify (the command)', () => {
	let tempDir: string;
	let savedEnv: string | undefined;
	let savedExitCode: typeof process.exitCode;
	let out: string[];
	let errors: string[];

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), 'poli-docs-verify-cmd-'));
		await writeFile(join(tempDir, 'invoice.pdf'), PDF_BYTES);
		savedEnv = process.env.POLI_PAGE_API_KEY;
		process.env.POLI_PAGE_API_KEY = testApiKey('live');
		savedExitCode = process.exitCode;
		process.exitCode = undefined;
		out = [];
		errors = [];
		vi.spyOn(console, 'log').mockImplementation((m: unknown = '') => void out.push(String(m)));
		vi.spyOn(console, 'error').mockImplementation(
			(m: unknown = '') => void errors.push(String(m))
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		process.exitCode = savedExitCode;
		if (savedEnv === undefined) {
			delete process.env.POLI_PAGE_API_KEY;
		} else {
			process.env.POLI_PAGE_API_KEY = savedEnv;
		}
		await rm(tempDir, { recursive: true, force: true });
	});

	const verify = (...args: string[]) =>
		createProgram().parseAsync(['documents', 'verify', join(tempDir, 'invoice.pdf'), ...args], {
			from: 'user',
		});

	it('exits 3, not 1, and prints no verdict when the API cannot be reached', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: new Error('down') }))
		);

		await verify();

		expect(process.exitCode).toBe(3);
		expect(out).toEqual([]);
		expect(errors.join('\n')).toMatch(/Cannot reach the API/);
	});

	it('exits 1 with the JSON verdict when no document matches', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify({ matches: [] }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				})
			)
		);

		await verify('--json');

		expect(process.exitCode).toBe(1);
		expect(JSON.parse(out.join('\n'))).toEqual({ sha256: PDF_SHA, matches: [] });
		expect(errors).toEqual([]);
	});

	it('exits 0 and leaves the exit code alone when a document matches', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify({ matches: [match('doc_1')] }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				})
			)
		);

		await verify('--json');

		expect(process.exitCode).toBeUndefined();
		expect(JSON.parse(out.join('\n'))).toEqual({ sha256: PDF_SHA, matches: [match('doc_1')] });
	});
});

describe('printVerify', () => {
	let lines: string[];
	const generated = new Date('2026-12-04T10:00:00.000Z').toLocaleString();

	beforeEach(() => {
		lines = [];
		vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
			lines.push(String(line ?? ''));
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('says that no reachable document has this content', () => {
		printVerify({ sha256: PDF_SHA, matches: [] }, 'invoice.pdf', chalk);

		expect(lines).toEqual([
			'✗ No document of the projects you can reach has this exact content.',
			`  SHA-256: ${PDF_SHA}`,
			'  A file changed after its generation (signed, compressed, merged) no longer matches.',
		]);
	});

	it('lists the matches', () => {
		printVerify(
			{
				sha256: PDF_SHA,
				matches: [
					match('doc_1'),
					match('doc_2', { projectSlug: null, templateSlug: null, state: 'deleted' }),
				],
			},
			'invoice.pdf',
			chalk
		);

		expect(lines).toEqual([
			'✓ invoice.pdf matches 2 documents',
			`  SHA-256: ${PDF_SHA}`,
			'',
			'  doc_1',
			'    Project:     invoices',
			'    Template:    invoice',
			'    Environment: live',
			`    Generated:   ${generated}`,
			'    State:       available',
			'',
			'  doc_2',
			'    Project:     (none)',
			'    Template:    (unknown)',
			'    Environment: live',
			`    Generated:   ${generated}`,
			'    State:       deleted',
		]);
	});

	it('says "1 document" for one match', () => {
		printVerify({ sha256: PDF_SHA, matches: [match('doc_1')] }, 'invoice.pdf', chalk);
		expect(lines[0]).toBe('✓ invoice.pdf matches 1 document');
	});

	it('says for each match whether the data matches, differs or was not recorded', () => {
		const result: DocumentsVerifyResult = {
			sha256: PDF_SHA,
			dataSha256: OTHER_SHA,
			matches: [
				{ ...match('doc_1'), dataMatches: true, recordedDataSha256: OTHER_SHA },
				{ ...match('doc_2'), dataMatches: false, recordedDataSha256: 'e'.repeat(64) },
				{ ...match('doc_3'), dataMatches: false, recordedDataSha256: null },
			],
		};

		printVerify(result, 'invoice.pdf', chalk);

		expect(lines[0]).toBe('✗ invoice.pdf matches 3 documents, but not the data file');
		expect(lines.filter((l) => l.startsWith('    Data:'))).toEqual([
			'    Data:        matches',
			'    Data:        differs',
			'    Data:        not recorded',
		]);
		expect(lines.join('\n')).not.toContain('mock file');
	});

	it('keeps the check mark when every data hash matches', () => {
		printVerify(
			{
				sha256: PDF_SHA,
				dataSha256: OTHER_SHA,
				matches: [{ ...match('doc_1'), dataMatches: true, recordedDataSha256: OTHER_SHA }],
			},
			'invoice.pdf',
			chalk
		);
		expect(lines[0]).toBe('✓ invoice.pdf matches 1 document');
	});

	it('prints the mock file hint', () => {
		printVerify(
			{
				sha256: PDF_SHA,
				dataSha256: OTHER_SHA,
				mockFileHint: true,
				matches: [{ ...match('doc_1'), dataMatches: false, recordedDataSha256: PDF_SHA }],
			},
			'invoice.pdf',
			chalk
		);

		expect(lines.slice(-3)).toEqual([
			'',
			'  The data file has a top-level "data" object, like a mock file. `poli render -d` sends',
			'  that inner object: verify with a file holding it alone.',
		]);
	});

	it('keeps text from the API on one line', () => {
		printVerify(
			{
				sha256: PDF_SHA,
				matches: [
					match('doc\n1', {
						projectSlug: 'a\nb',
						templateSlug: 'c\u001b[2Jd',
						environment: 'live\nx',
					}),
				],
			},
			'invoice.pdf',
			chalk
		);

		expect(lines).toHaveLength(9);
		for (const line of lines) {
			expect(line).not.toMatch(/[\n\u001b]/);
		}
	});
});
