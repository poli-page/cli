import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { executePublish } from '../../src/commands/publish.js';
import { createProgram } from '../../src/program.js';
import { seedSession } from '../helpers/session.js';
import {
	ApiError,
	EnvironmentNotFoundError,
	EnvironmentProtectedError,
	ProjectNotFoundError,
	UnsupportedFileTypeError,
	type ApiClient,
	type DeclaredFile,
	type EnvironmentInfo,
	type MeResponse,
	type PublishBody,
	type PublishResult,
} from '../../src/api-client.js';
import { ExitCode, errorToExitCode } from '../../src/exit-codes.js';
import { testApiKey } from '../helpers/api-key.js';
import { MANIFEST_FILENAME } from '../../src/constants.js';
import { createFakeApiClient } from '../helpers/fake-api-client.js';
import { plantFilesOverLimit } from '../helpers/over-limit-project.js';
import { stubHome } from '../helpers/fake-home.js';

const { confirmMock } = vi.hoisted(() => ({ confirmMock: vi.fn() }));
vi.mock('@inquirer/prompts', () => ({ confirm: confirmMock }));

const MANIFEST = {
	project: { name: 'Invoices' },
	templates: [
		{
			name: 'invoice',
			template: 'templates/invoice/invoice.html',
			mock: 'templates/invoice/invoice.json',
		},
	],
	cloud: {
		orgSlug: 'acme',
		orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
		projectSlug: 'invoices',
		projectId: '8274f64d-4ea2-4f96-b596-5727a7b17268',
	},
};

function environment(name: string, isProtected: boolean): EnvironmentInfo {
	return {
		name,
		kind: name === 'sandbox' ? 'sandbox' : 'standard',
		protected: isProtected,
		readOnly: false,
		createdAt: '2026-10-01T00:00:00.000Z',
		projectCount: 0,
	};
}

const ENVIRONMENTS = [environment('sandbox', false), environment('live', true)];

function publishResult(over: Partial<PublishResult> = {}): PublishResult {
	return {
		environment: 'sandbox',
		project: 'invoices',
		publishedAt: '2026-10-26T10:00:00.000Z',
		bundleHash: `sha256:${'ab'.repeat(32)}`,
		logId: 'log_1',
		fileCount: 3,
		totalBytes: 120,
		...over,
	};
}

interface PublishCall {
	authorization: string;
	orgId: string | undefined;
	project: string;
	body: PublishBody;
}

const SERVICE_KEY = testApiKey('staging');

function keyMe(auth: Partial<MeResponse['auth']> = {}): MeResponse {
	return {
		auth: {
			mode: 'api-key',
			keyType: 'service',
			environment: 'staging',
			role: 'developer',
			...auth,
		},
		user: null,
		key: null,
		org: {
			id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
			slug: 'acme',
			name: 'Acme',
			tier: 'free',
			lifecycleStatus: 'active',
		},
	};
}

function makeClient(calls: PublishCall[], overrides: Partial<ApiClient> = {}): ApiClient {
	return createFakeApiClient({
		getOrganizations: async () => [
			{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
		],
		listProjects: async () => [
			{ id: '8274f64d-4ea2-4f96-b596-5727a7b17268', name: 'Invoices', slug: 'invoices' },
		],
		listEnvironments: async () => ENVIRONMENTS,
		publish: async (authorization, orgId, project, body) => {
			calls.push({ authorization, orgId, project, body });
			return publishResult({ environment: body.environment });
		},
		...overrides,
	});
}

describe('poli publish', () => {
	let projectDir: string;
	let fakeHome: string;

	beforeEach(async () => {
		vi.stubEnv('CI', '');
		vi.stubEnv('POLI_PAGE_API_KEY', '');
		projectDir = await mkdtemp(join(tmpdir(), 'poli-publish-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-publish-home-'));
		await seedSession(
			{
				session: 'session-token',
				user: { id: 'u1', name: 'X', email: 'x@x' },
			},
			fakeHome
		);
		await writeFile(join(projectDir, MANIFEST_FILENAME), JSON.stringify(MANIFEST));
		await writeFile(join(projectDir, 'tailwind.css'), '@import "tailwindcss";');
		await mkdir(join(projectDir, 'templates', 'invoice'), { recursive: true });
		await writeFile(join(projectDir, 'templates', 'invoice', 'invoice.html'), '<h1>é</h1>');
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(projectDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
	});

	function run(options: Parameters<typeof executePublish>[0], client: ApiClient) {
		return executePublish({
			cwd: projectDir,
			homeDir: fakeHome,
			apiClient: client,
			...options,
		});
	}

	describe('success', () => {
		it('publishes the bundle to the project slug with the session and the manifest org id', async () => {
			const calls: PublishCall[] = [];
			const listed: string[][] = [];
			const result = await run(
				{ env: 'sandbox', message: 'First release' },
				makeClient(calls, {
					listEnvironments: async (authorization, orgId) => {
						listed.push([authorization, orgId]);
						return ENVIRONMENTS;
					},
				})
			);

			expect(result).toEqual({ ...publishResult(), credential: 'session' });
			expect(listed).toEqual([
				['Bearer session-token', '0e89d99e-1516-4b48-baa1-f49e660ad1c1'],
			]);
			expect(calls).toHaveLength(1);
			expect(calls[0].authorization).toBe('Bearer session-token');
			expect(calls[0].orgId).toBe('0e89d99e-1516-4b48-baa1-f49e660ad1c1');
			expect(calls[0].project).toBe('invoices');
			expect(calls[0].body.environment).toBe('sandbox');
			expect(calls[0].body.message).toBe('First release');
		});

		it('omits message when none is given', async () => {
			const calls: PublishCall[] = [];
			await run({ env: 'sandbox' }, makeClient(calls));
			expect('message' in calls[0].body).toBe(false);
		});

		it('accepts a message of exactly 500 characters', async () => {
			const calls: PublishCall[] = [];
			await run({ env: 'sandbox', message: 'x'.repeat(500) }, makeClient(calls));
			expect(calls[0].body.message).toHaveLength(500);
		});
	});

	describe('bundle', () => {
		it('holds exactly the accepted file set, each entry with its encoding', async () => {
			const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x80, 0x00, 0xab]);
			const font = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0xff]);
			await writeFile(join(projectDir, 'templates', 'invoice', 'invoice.json'), '{"n":1}');
			await writeFile(
				join(projectDir, 'templates', 'invoice', 'tailwind-additions.css'),
				'.x{}'
			);
			await mkdir(join(projectDir, 'partials'), { recursive: true });
			await writeFile(join(projectDir, 'partials', 'header.html'), '<header></header>');
			await mkdir(join(projectDir, 'assets', 'images'), { recursive: true });
			await writeFile(join(projectDir, 'assets', 'images', 'logo.png'), png);
			await mkdir(join(projectDir, 'assets', 'fonts'), { recursive: true });
			await writeFile(join(projectDir, 'assets', 'fonts', 'inter.woff2'), font);
			// Text files of the set (ADR-020).
			await writeFile(join(projectDir, '.gitignore'), 'output/\n');
			await writeFile(join(projectDir, 'README.md'), '# Invoices');
			// Outside the accepted set: never sent.
			await mkdir(join(projectDir, 'output', 'invoice'), { recursive: true });
			await writeFile(join(projectDir, 'output', 'invoice', 'invoice.pdf'), 'pdf');
			await mkdir(join(projectDir, 'node_modules', 'pkg'), { recursive: true });
			await writeFile(join(projectDir, 'node_modules', 'pkg', 'index.html'), 'x');
			await writeFile(join(projectDir, 'templates', 'invoice', 'notes.md'), 'x');

			const calls: PublishCall[] = [];
			await run({ env: 'sandbox' }, makeClient(calls));

			const manifest = await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8');
			expect(calls[0].body.files).toEqual([
				{ path: '.gitignore', encoding: 'utf8', content: 'output/\n' },
				{ path: 'README.md', encoding: 'utf8', content: '# Invoices' },
				{
					path: 'assets/fonts/inter.woff2',
					encoding: 'base64',
					content: font.toString('base64'),
				},
				{
					path: 'assets/images/logo.png',
					encoding: 'base64',
					content: png.toString('base64'),
				},
				{ path: 'partials/header.html', encoding: 'utf8', content: '<header></header>' },
				{ path: MANIFEST_FILENAME, encoding: 'utf8', content: manifest },
				{ path: 'tailwind.css', encoding: 'utf8', content: '@import "tailwindcss";' },
				{ path: 'templates/invoice/invoice.html', encoding: 'utf8', content: '<h1>é</h1>' },
				{ path: 'templates/invoice/invoice.json', encoding: 'utf8', content: '{"n":1}' },
				{
					path: 'templates/invoice/tailwind-additions.css',
					encoding: 'utf8',
					content: '.x{}',
				},
			]);
		});

		it('refuses a project over the file limits before any request', async () => {
			await plantFilesOverLimit(projectDir);
			const err = await run({ env: 'sandbox', yes: true }, createFakeApiClient({})).catch((e) => e);
			expect(err.message).toMatch(/more than 1000 files/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
		});

		it('refuses a project over the file limits with an API key, before any request', async () => {
			await plantFilesOverLimit(projectDir);
			vi.stubEnv('POLI_PAGE_API_KEY', testApiKey('sandbox'));
			const err = await run({ env: 'sandbox', yes: true }, createFakeApiClient({})).catch((e) => e);
			expect(err.message).toMatch(/more than 1000 files/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
		});

		it('stages a bundle over 5 MiB: the manifest inline, the other files by hash', async () => {
			await mkdir(join(projectDir, 'assets', 'images'), { recursive: true });
			// 4 MiB of bytes is about 5.3 MiB once base64-encoded.
			const huge = Buffer.alloc(4 * 1024 * 1024, 1);
			await writeFile(join(projectDir, 'assets', 'images', 'huge.png'), huge);
			const prepares: Array<{ environment: string; files: DeclaredFile[] }> = [];
			const puts: Array<{ url: string; bytes: number }> = [];
			vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
				puts.push({ url, bytes: (init.body as Buffer).length });
				return new Response(null, { status: 200 });
			});
			const calls: PublishCall[] = [];
			await run(
				{ env: 'sandbox', yes: true },
				makeClient(calls, {
					preparePublishUpload: async (_auth, _org, _project, environment, files) => {
						prepares.push({ environment, files });
						return {
							uploadId: 'up-1',
							// The draft holds the template with this hash already.
							reused: ['templates/invoice/invoice.html'],
							files: files
								.filter((f) => f.path !== 'templates/invoice/invoice.html')
								.map((f) => ({ path: f.path, url: `https://s3.test/${f.path}`, headers: {} })),
						};
					},
				})
			);

			expect(prepares).toHaveLength(1);
			expect(prepares[0]!.environment).toBe('sandbox');
			const declared = prepares[0]!.files.map((f) => f.path);
			expect(declared).not.toContain(MANIFEST_FILENAME);
			expect(prepares[0]!.files.find((f) => f.path === 'assets/images/huge.png')).toEqual({
				path: 'assets/images/huge.png',
				size: huge.length,
				sha256: createHash('sha256').update(huge).digest('hex'),
			});
			expect(puts.map((p) => p.url).sort()).toEqual(
				declared.filter((p) => p !== 'templates/invoice/invoice.html').map((p) => `https://s3.test/${p}`).sort()
			);
			const body = calls[0]!.body;
			expect(body.uploadId).toBe('up-1');
			expect(body.files.filter((f) => 'content' in f).map((f) => f.path)).toEqual([MANIFEST_FILENAME]);
			expect(body.files.filter((f) => 'sha256' in f).map((f) => f.path)).toEqual(declared);
		});
	});

	describe('local validation (before any API call)', () => {
		const noCall = () => createFakeApiClient({});

		it.each(['Live', '1live', 'live_eu', 'live--eu', 'live-', '-live', 'a'.repeat(21)])(
			'refuses the environment name %j with exit 2',
			async (name) => {
				const err = await run({ env: name }, noCall()).catch((e) => e);
				expect(err.message).toContain(`"${name}"`);
				expect(err.message).toMatch(/1-20 characters/);
				expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			}
		);

		it('accepts a 20-character name with inner hyphens', async () => {
			const calls: PublishCall[] = [];
			const name = 'eu-west-2-staging-ab';
			expect(name).toHaveLength(20);
			await run(
				{ env: name },
				makeClient(calls, { listEnvironments: async () => [environment(name, false)] })
			);
			expect(calls[0].body.environment).toBe(name);
		});

		it('requires --env: there is no default environment', async () => {
			const err = await run({}, noCall()).catch((e) => e);
			expect(err.message).toMatch(/--env/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
		});

		it('refuses --env draft: the draft is not an environment', async () => {
			const err = await run({ env: 'draft' }, noCall()).catch((e) => e);
			expect(err.message).toMatch(/draft.*not an environment/i);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
		});

		it('refuses a message over 500 characters with exit 2', async () => {
			const err = await run({ env: 'sandbox', message: 'x'.repeat(501) }, noCall()).catch(
				(e) => e
			);
			expect(err.message).toMatch(/500/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
		});

		it('refuses an unlinked project (exit 6)', async () => {
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({ ...MANIFEST, cloud: undefined })
			);
			const err = await run({ env: 'sandbox' }, noCall()).catch((e) => e);
			expect(err.message).toMatch(/poli link/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_LOCAL_STATE);
		});

		it('refuses a linked manifest without cloud.projectSlug (exit 6)', async () => {
			const { projectSlug: _omitted, ...cloud } = MANIFEST.cloud;
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({ ...MANIFEST, cloud })
			);
			const err = await run({ env: 'sandbox' }, noCall()).catch((e) => e);
			expect(err.message).toMatch(/poli link/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_LOCAL_STATE);
		});

		it('refuses a linked manifest without cloud.orgId when logged in (exit 6)', async () => {
			const { orgId: _omitted, ...cloud } = MANIFEST.cloud;
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({ ...MANIFEST, cloud })
			);
			const err = await run({ env: 'sandbox' }, noCall()).catch((e) => e);
			expect(err.message).toMatch(/poli link/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_LOCAL_STATE);
		});

		it('refuses a folder without poli-page.json (exit 6)', async () => {
			await rm(join(projectDir, MANIFEST_FILENAME));
			const err = await run({ env: 'sandbox' }, noCall()).catch((e) => e);
			expect(err.message).toMatch(/No poli-page\.json/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_LOCAL_STATE);
		});

		it('refuses when not logged in (exit 4)', async () => {
			await rm(fakeHome, { recursive: true, force: true });
			const err = await run({ env: 'sandbox' }, noCall()).catch((e) => e);
			expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHENTICATED);
		});

		it('checks the link before auth: unlinked, logged out and no key exits 6', async () => {
			await rm(fakeHome, { recursive: true, force: true });
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({ ...MANIFEST, cloud: undefined })
			);
			const err = await run({ env: 'sandbox' }, noCall()).catch((e) => e);
			expect(err.message).toMatch(/poli link/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_LOCAL_STATE);
		});
	});

	describe('a manifest whose ids name different projects', () => {
		it('refuses a projectSlug that is not the projectId, exit 6, without publishing', async () => {
			const calls: PublishCall[] = [];
			const client = makeClient(calls, {
				listProjects: async () => [
					{
						id: '8274f64d-4ea2-4f96-b596-5727a7b17268',
						name: 'Payroll',
						slug: 'payroll',
					},
					{ id: 'proj_2', name: 'Invoices', slug: 'invoices' },
				],
			});
			const err = await run({ env: 'sandbox', yes: true }, client).catch((e) => e);
			expect(err.message).toMatch(
				/projectSlug "invoices" is not project "8274f64d-4ea2-4f96-b596-5727a7b17268"/
			);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_LOCAL_STATE);
			expect(calls).toHaveLength(0);
		});

		it('refuses an orgId that is not the orgSlug organization, without publishing', async () => {
			const calls: PublishCall[] = [];
			const client = makeClient(calls, {
				getOrganizations: async () => [{ id: 'org_9', name: 'Acme', slug: 'acme' }],
			});
			const err = await run({ env: 'sandbox', yes: true }, client).catch((e) => e);
			expect(err.message).toMatch(
				/orgId "0e89d99e-1516-4b48-baa1-f49e660ad1c1" is not organization "acme" \(org_9\)/
			);
			expect(calls).toHaveLength(0);
		});

		it('refuses a projectId that is not its projectSlug project, exit 6, without publishing', async () => {
			const calls: PublishCall[] = [];
			const client = makeClient(calls, {
				listProjects: async () => [{ id: 'proj_2', name: 'Invoices', slug: 'invoices' }],
			});
			const err = await run({ env: 'sandbox', yes: true }, client).catch((e) => e);
			expect(err.message).toMatch(
				/projectId "8274f64d-4ea2-4f96-b596-5727a7b17268" is not a project of "acme", whose project "invoices" is proj_2/
			);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_LOCAL_STATE);
			expect(calls).toHaveLength(0);
		});
	});

	it('a project the organization no longer lists is PROJECT_NOT_FOUND, exit 2, without publishing', async () => {
		const calls: PublishCall[] = [];
		const client = makeClient(calls, { listProjects: async () => [] });
		const err = await run({ env: 'sandbox', yes: true }, client).catch((e) => e);
		expect(err).toBeInstanceOf(ProjectNotFoundError);
		expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
		expect(calls).toHaveLength(0);
	});

	describe('unknown environment', () => {
		it('names the environment and the ones that exist, exit 2, without publishing', async () => {
			const calls: PublishCall[] = [];
			const err = await run({ env: 'staging' }, makeClient(calls)).catch((e) => e);
			expect(err).toBeInstanceOf(EnvironmentNotFoundError);
			expect(err.message).toContain('"staging"');
			expect(err.message).toContain('sandbox, live');
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			expect(calls).toHaveLength(0);
		});

		it('names the environment and the others that exist when the API answers ENVIRONMENT_NOT_FOUND', async () => {
			const client = makeClient([], {
				publish: async () => {
					throw new EnvironmentNotFoundError('404 ENVIRONMENT_NOT_FOUND');
				},
			});
			const err = await run({ env: 'sandbox' }, client).catch((e) => e);
			expect(err).toBeInstanceOf(EnvironmentNotFoundError);
			expect(err.message).toContain('"sandbox"');
			expect(err.message).toContain('Environments: live.');
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
		});
	});

	describe('protected environment', () => {
		it('asks for confirmation and publishes on yes', async () => {
			const calls: PublishCall[] = [];
			const confirmFn = vi.fn(async () => true);
			await run({ env: 'live', confirmFn }, makeClient(calls));
			expect(confirmFn).toHaveBeenCalledWith('live');
			expect(calls).toHaveLength(1);
		});

		it('publishes nothing when the confirmation is declined', async () => {
			const calls: PublishCall[] = [];
			const err = await run(
				{ env: 'live', confirmFn: async () => false },
				makeClient(calls)
			).catch((e) => e);
			expect(err.message).toMatch(/cancelled/i);
			expect(calls).toHaveLength(0);
		});

		it('without a TTY (no confirmFn) requires --yes: exit 2 and no publish', async () => {
			const calls: PublishCall[] = [];
			const err = await run({ env: 'live' }, makeClient(calls)).catch((e) => e);
			expect(err.message).toContain('"live" is protected');
			expect(err.message).toMatch(/--yes/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			expect(calls).toHaveLength(0);
		});

		it('--yes skips the confirmation', async () => {
			const calls: PublishCall[] = [];
			const confirmFn = vi.fn(async () => false);
			await run({ env: 'live', yes: true, confirmFn }, makeClient(calls));
			expect(confirmFn).not.toHaveBeenCalled();
			expect(calls).toHaveLength(1);
		});

		it('CI=true is not consent: without --yes nothing is published (exit 2)', async () => {
			vi.stubEnv('CI', 'true');
			const calls: PublishCall[] = [];
			const err = await run({ env: 'live' }, makeClient(calls)).catch((e) => e);
			expect(err.message).toContain('"live" is protected');
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			expect(calls).toHaveLength(0);
		});

		it('CI=true still asks when a prompt is available', async () => {
			vi.stubEnv('CI', 'true');
			const calls: PublishCall[] = [];
			const confirmFn = vi.fn(async () => false);
			await run({ env: 'live', confirmFn }, makeClient(calls)).catch(() => undefined);
			expect(confirmFn).toHaveBeenCalledWith('live');
			expect(calls).toHaveLength(0);
		});

		it('an unprotected environment never asks', async () => {
			const calls: PublishCall[] = [];
			const confirmFn = vi.fn(async () => false);
			await run({ env: 'sandbox', confirmFn }, makeClient(calls));
			expect(confirmFn).not.toHaveBeenCalled();
			expect(calls).toHaveLength(1);
		});

		it('ENVIRONMENT_PROTECTED from the API exits 5 and says the maintainer role is required', async () => {
			const client = makeClient([], {
				publish: async () => {
					throw new EnvironmentProtectedError('403 ENVIRONMENT_PROTECTED');
				},
			});
			const err = await run({ env: 'live', yes: true }, client).catch((e) => e);
			expect(err).toBeInstanceOf(EnvironmentProtectedError);
			expect(err.message).toBe(
				'Environment "live" is protected: publishing to it needs the maintainer role on the project (an owner or admin of the organization, or a member with maintainer access on the project).'
			);
			expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHORIZED);
		});
	});

	describe('with a service key in POLI_PAGE_API_KEY', () => {
		let order: string[];

		function keyClient(
			calls: PublishCall[],
			me: MeResponse,
			overrides: Partial<ApiClient> = {}
		): ApiClient {
			// No getOrganizations or listEnvironments: the fake rejects any call to them.
			return createFakeApiClient({
				getMe: async (authorization, orgIdHeader) => {
					order.push(`getMe ${authorization} ${orgIdHeader}`);
					return me;
				},
				publish: async (authorization, orgId, project, body) => {
					order.push('publish');
					calls.push({ authorization, orgId, project, body });
					return publishResult({ environment: body.environment });
				},
				...overrides,
			});
		}

		beforeEach(async () => {
			await rm(fakeHome, { recursive: true, force: true });
			vi.stubEnv('POLI_PAGE_API_KEY', SERVICE_KEY);
			order = [];
		});

		it('reads the key from GET /v1/me, then publishes to the project slug without X-Poli-Org-Id', async () => {
			const calls: PublishCall[] = [];
			const result = await run(
				{ env: 'staging', message: 'From CI' },
				keyClient(calls, keyMe())
			);

			expect(result).toEqual({
				...publishResult({ environment: 'staging' }),
				credential: 'api-key',
			});
			expect(order).toEqual([`getMe Bearer ${SERVICE_KEY} undefined`, 'publish']);
			expect(calls).toHaveLength(1);
			expect(calls[0].authorization).toBe(`Bearer ${SERVICE_KEY}`);
			expect(calls[0].orgId).toBeUndefined();
			expect(calls[0].project).toBe('invoices');
			expect(calls[0].body.environment).toBe('staging');
			expect(calls[0].body.message).toBe('From CI');
			expect(calls[0].body.files.map((f) => f.path)).toContain(MANIFEST_FILENAME);
		});

		it("refuses an --env other than the key's environment before the publish call, naming it, exit 2", async () => {
			const calls: PublishCall[] = [];
			const err = await run({ env: 'live', yes: true }, keyClient(calls, keyMe())).catch(
				(e) => e
			);
			expect(err.message).toContain('"staging"');
			expect(err.message).toContain('"live"');
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			expect(calls).toHaveLength(0);
		});

		it("refuses another --env with a session stored, saying to unset the key to use the session", async () => {
			await seedSession(
				{
					session: 'session-token',
					user: { id: 'u1', name: 'X', email: 'x@x' },
				},
				fakeHome
			);
			const calls: PublishCall[] = [];
			const err = await run({ env: 'live', yes: true }, keyClient(calls, keyMe())).catch(
				(e) => e
			);
			expect(err.message).toMatch(
				/, or use a key for "live"\. Your `poli login` session is not used while POLI_PAGE_API_KEY is set: unset it to use the session\.$/
			);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			expect(calls).toHaveLength(0);
		});

		it("compares --env with the environment the key carries (K1), not /v1/me's", async () => {
			const calls: PublishCall[] = [];
			await run({ env: 'staging' }, keyClient(calls, keyMe({ environment: 'live' })));
			expect(calls).toHaveLength(1);
			expect(calls[0].body.environment).toBe('staging');
		});

		it("refuses a key of another organization than cloud.orgId before the publish call, naming both, exit 2", async () => {
			const calls: PublishCall[] = [];
			const me = keyMe();
			me.org = {
				id: '5b1f1c1e-9a43-4a8e-bb3a-0f6c2d9e7a10',
				slug: 'globex',
				name: 'Globex',
				tier: 'free',
				lifecycleStatus: 'active',
			};
			const err = await run({ env: 'staging' }, keyClient(calls, me)).catch((e) => e);
			expect(err.message).toBe(
				'This API key belongs to organization "Globex" (globex, 5b1f1c1e-9a43-4a8e-bb3a-0f6c2d9e7a10), but this folder is linked to organization "acme" (0e89d99e-1516-4b48-baa1-f49e660ad1c1). Use a key of "acme", or run `poli unlink`, then `poli link`.'
			);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			expect(order).toEqual([`getMe Bearer ${SERVICE_KEY} undefined`]);
			expect(calls).toHaveLength(0);
		});

		it('refuses a key of another organization with a session stored, saying to unset the key to use the session', async () => {
			await seedSession(
				{
					session: 'session-token',
					user: { id: 'u1', name: 'X', email: 'x@x' },
				},
				fakeHome
			);
			const calls: PublishCall[] = [];
			const me = { ...keyMe(), org: null };
			const err = await run({ env: 'staging' }, keyClient(calls, me)).catch((e) => e);
			expect(err.message).toMatch(
				/, or run `poli unlink`, then `poli link`\. Your `poli login` session is not used while POLI_PAGE_API_KEY is set: unset it to use the session\.$/
			);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			expect(calls).toHaveLength(0);
		});

		it('refuses a key /v1/me names no organization for when cloud.orgId is set, exit 2', async () => {
			const calls: PublishCall[] = [];
			const me = { ...keyMe(), org: null };
			const err = await run({ env: 'staging' }, keyClient(calls, me)).catch((e) => e);
			expect(err.message).toMatch(
				/^This API key belongs to no known organization, but this folder is linked to organization "acme" \(0e89d99e-1516-4b48-baa1-f49e660ad1c1\)\./
			);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			expect(calls).toHaveLength(0);
		});

		it('publishes as today when the manifest has no cloud.orgId', async () => {
			const { orgId: _omitted, ...cloud } = MANIFEST.cloud;
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({ ...MANIFEST, cloud })
			);
			const calls: PublishCall[] = [];
			const me = keyMe();
			me.org = { ...me.org!, id: '5b1f1c1e-9a43-4a8e-bb3a-0f6c2d9e7a10', slug: 'globex' };
			await run({ env: 'staging' }, keyClient(calls, me));
			expect(calls).toHaveLength(1);
			expect(calls[0].project).toBe('invoices');
		});

		it('still requires --env', async () => {
			const err = await run({}, keyClient([], keyMe())).catch((e) => e);
			expect(err.message).toMatch(/--env is required/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			expect(order).toEqual([]);
		});

		it('refuses a standard key before the publish call, exit 5', async () => {
			const calls: PublishCall[] = [];
			const me = keyMe({ keyType: 'standard', role: null });
			const err = await run({ env: 'staging' }, keyClient(calls, me)).catch((e) => e);
			expect(err.message).toBe(
				'Standard API keys can only render. Use a service key or `poli login`.'
			);
			expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHORIZED);
			expect(calls).toHaveLength(0);
		});

		it('refuses a standard key with a session stored, saying to unset the key to use the session', async () => {
			await seedSession(
				{
					session: 'session-token',
					user: { id: 'u1', name: 'X', email: 'x@x' },
				},
				fakeHome
			);
			const calls: PublishCall[] = [];
			const me = keyMe({ keyType: 'standard', role: null });
			const err = await run({ env: 'staging' }, keyClient(calls, me)).catch((e) => e);
			expect(err.message).toBe(
				'Standard API keys can only render. Use a service key. Your `poli login` session is not used while POLI_PAGE_API_KEY is set: unset it to use the session.'
			);
			expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHORIZED);
			expect(calls).toHaveLength(0);
		});

		it('never prompts: the API decides on a protected environment', async () => {
			const calls: PublishCall[] = [];
			const confirmFn = vi.fn(async () => false);
			vi.stubEnv('POLI_PAGE_API_KEY', testApiKey('live'));
			await run(
				{ env: 'live', confirmFn },
				keyClient(calls, keyMe({ environment: 'live', role: 'admin' }))
			);
			expect(confirmFn).not.toHaveBeenCalled();
			expect(calls).toHaveLength(1);
		});

		it('ENVIRONMENT_PROTECTED from the API exits 5 and says the key needs the admin role', async () => {
			vi.stubEnv('POLI_PAGE_API_KEY', testApiKey('live'));
			const client = keyClient([], keyMe({ environment: 'live' }), {
				publish: async () => {
					throw new EnvironmentProtectedError('403 ENVIRONMENT_PROTECTED');
				},
			});
			const err = await run({ env: 'live' }, client).catch((e) => e);
			expect(err).toBeInstanceOf(EnvironmentProtectedError);
			expect(err.message).toContain('"live"');
			expect(err.message).toMatch(/`admin` role/);
			expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHORIZED);
		});

		it('names the environment when the API answers ENVIRONMENT_NOT_FOUND, exit 2', async () => {
			const client = keyClient([], keyMe(), {
				publish: async () => {
					throw new EnvironmentNotFoundError('404 ENVIRONMENT_NOT_FOUND');
				},
			});
			const err = await run({ env: 'staging' }, client).catch((e) => e);
			expect(err.message).toBe('Environment "staging" does not exist in this organization.');
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
		});

		it('the key wins over a stored session', async () => {
			await seedSession(
				{
					session: 'session-token',
					user: { id: 'u1', name: 'X', email: 'x@x' },
				},
				fakeHome
			);
			const calls: PublishCall[] = [];
			// keyClient stubs no listEnvironments: the key path never lists the session's org.
			const result = await run({ env: 'staging' }, keyClient(calls, keyMe()));
			expect(result.credential).toBe('api-key');
			expect(order).toEqual([`getMe Bearer ${SERVICE_KEY} undefined`, 'publish']);
			expect(calls[0].authorization).toBe(`Bearer ${SERVICE_KEY}`);
			expect(calls[0].orgId).toBeUndefined();
		});

		it('refuses an unlinked folder (exit 6) without calling the API', async () => {
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({ ...MANIFEST, cloud: undefined })
			);
			const err = await run({ env: 'staging' }, keyClient([], keyMe())).catch((e) => e);
			expect(err.message).toMatch(/poli link/);
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_LOCAL_STATE);
			expect(order).toEqual([]);
		});

		it('refuses a POLI_PAGE_API_KEY that is not an API key (exit 4) without calling the API', async () => {
			vi.stubEnv('POLI_PAGE_API_KEY', 'not_a_key');
			const err = await run({ env: 'staging' }, keyClient([], keyMe())).catch((e) => e);
			expect(err.message).toMatch(/POLI_PAGE_API_KEY/);
			expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHENTICATED);
			expect(order).toEqual([]);
		});
	});

	describe('other API errors', () => {
		it('PUBLISH_IN_PROGRESS exits 3, says another publish of the pair is running, and is not retried', async () => {
			let attempts = 0;
			const client = makeClient([], {
				publish: async () => {
					attempts += 1;
					throw new ApiError('PUBLISH_IN_PROGRESS', 409, '409 PUBLISH_IN_PROGRESS');
				},
			});
			const err = await run({ env: 'sandbox' }, client).catch((e) => e);
			expect(err.message).toMatch(/another publish/i);
			expect(err.message).toContain('invoices');
			expect(err.message).toContain('"sandbox"');
			expect(errorToExitCode(err)).toBe(ExitCode.NETWORK_OR_API_ERROR);
			expect(attempts).toBe(1);
		});

		it('UNSUPPORTED_FILE_TYPE exits 2 with the path the API names', async () => {
			const detail =
				'Unsupported project file "templates/invoice/x.svg". Accepted: poli-page.json, …';
			const client = makeClient([], {
				publish: async () => {
					throw new UnsupportedFileTypeError(detail);
				},
			});
			const err = await run({ env: 'sandbox' }, client).catch((e) => e);
			expect(err.message).toContain('templates/invoice/x.svg');
			expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
		});
	});

	describe('the command', () => {
		const API_URL = 'https://api.poli.page';
		const RESULT = publishResult({ bundleHash: `sha256:0123456789abcdef${'0'.repeat(48)}` });
		let fetchMock: ReturnType<typeof vi.fn>;
		let publishAnswer: () => Response;
		let meAnswer: () => Response;
		let logs: string[];
		let errors: string[];
		let savedExitCode: typeof process.exitCode;
		let savedTTY: { stdin: boolean | undefined; stdout: boolean | undefined };

		function setTTY(stdin: boolean, stdout: boolean) {
			process.stdin.isTTY = stdin;
			process.stdout.isTTY = stdout;
		}

		function publishCalls() {
			return fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/publish'));
		}

		function poli(...args: string[]) {
			return createProgram().parseAsync(['publish', ...args], { from: 'user' });
		}

		function jsonResponse(status: number, body: unknown) {
			return new Response(JSON.stringify(body), {
				status,
				headers: { 'Content-Type': 'application/json' },
			});
		}

		beforeEach(() => {
			stubHome(fakeHome);
			vi.stubEnv('POLI_API_URL', API_URL);
			vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
			publishAnswer = () => jsonResponse(200, RESULT);
			meAnswer = () => new Response('unexpected', { status: 500 });
			fetchMock = vi.fn(async (url: string) => {
				if (url === `${API_URL}/v1/me`) return meAnswer();
				if (
					url.endsWith('/organizations/0e89d99e-1516-4b48-baa1-f49e660ad1c1/environments')
				) {
					return jsonResponse(200, ENVIRONMENTS);
				}
				if (url === `${API_URL}/api/organizations`) {
					return jsonResponse(200, [
						{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
					]);
				}
				if (
					url ===
					`${API_URL}/api/organizations/0e89d99e-1516-4b48-baa1-f49e660ad1c1/projects`
				) {
					return jsonResponse(200, [
						{
							id: '8274f64d-4ea2-4f96-b596-5727a7b17268',
							name: 'Invoices',
							slug: 'invoices',
						},
					]);
				}
				if (url === `${API_URL}/v1/projects/invoices/publish`) return publishAnswer();
				return new Response('unexpected', { status: 500 });
			});
			vi.stubGlobal('fetch', fetchMock);
			logs = [];
			errors = [];
			vi.spyOn(console, 'log').mockImplementation((msg: unknown = '') => {
				logs.push(stripVTControlCharacters(String(msg)));
			});
			vi.spyOn(console, 'error').mockImplementation((msg: unknown = '') => {
				errors.push(stripVTControlCharacters(String(msg)));
			});
			savedExitCode = process.exitCode;
			process.exitCode = undefined;
			savedTTY = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
			confirmMock.mockReset();
		});

		afterEach(() => {
			process.stdin.isTTY = savedTTY.stdin as true;
			process.stdout.isTTY = savedTTY.stdout as true;
			process.exitCode = savedExitCode;
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		it('prints the environment, project, 12-character hash, file count and log id in a TTY', async () => {
			setTTY(true, true);
			await poli('--env', 'sandbox');
			expect(errors).toEqual([]);
			expect(process.exitCode).toBeUndefined();
			expect(logs).toEqual([
				'✓ Published invoices to sandbox',
				'  Bundle:  0123456789ab (3 files)',
				'  Log id:  log_1',
				'  Auth:    session (poli login)',
			]);
			expect(publishCalls()).toHaveLength(1);
		});

		it('prints the result as JSON with --json', async () => {
			setTTY(true, true);
			await poli('--env', 'sandbox', '--json');
			expect(JSON.parse(logs.join('\n'))).toEqual({ ...RESULT, credential: 'session' });
		});

		it('prints the result as JSON when stdout is piped', async () => {
			setTTY(true, false);
			await poli('--env', 'sandbox', '--yes');
			expect(JSON.parse(logs.join('\n'))).toEqual({ ...RESULT, credential: 'session' });
		});

		it('--env draft exits 2 with the reason on stderr and calls no API', async () => {
			setTTY(true, true);
			await poli('--env', 'draft');
			expect(process.exitCode).toBe(ExitCode.INVALID_USAGE);
			expect(errors.join('\n')).toMatch(/draft.*not an environment/i);
			expect(logs).toEqual([]);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it('PUBLISH_IN_PROGRESS from the API: the reason on stderr, exit 3, one attempt, even with --json', async () => {
			setTTY(true, true);
			publishAnswer = () =>
				jsonResponse(409, { error: 'PUBLISH_IN_PROGRESS', requestId: 'req-test' });
			await poli('--env', 'sandbox', '--json');
			expect(process.exitCode).toBe(ExitCode.NETWORK_OR_API_ERROR);
			expect(errors).toEqual([
				'Another publish of invoices to "sandbox" is running. Wait for it to finish, then publish again.',
			]);
			expect(logs).toEqual([]);
			expect(publishCalls()).toHaveLength(1);
		});

		it('UNSUPPORTED_FILE_TYPE from the API: the path it names on stderr, exit 2', async () => {
			setTTY(true, true);
			publishAnswer = () =>
				jsonResponse(400, {
					error: 'UNSUPPORTED_FILE_TYPE',
					detail: 'Unsupported project file "templates/invoice/x.svg".',
					requestId: 'req-test',
				});
			await poli('--env', 'sandbox');
			expect(process.exitCode).toBe(ExitCode.INVALID_USAGE);
			expect(errors.join('\n')).toContain('templates/invoice/x.svg');
			expect(logs).toEqual([]);
		});

		it('publishes with a service key and no session: GET /v1/me, then the publish without X-Poli-Org-Id', async () => {
			setTTY(true, true);
			await rm(fakeHome, { recursive: true, force: true });
			vi.stubEnv('POLI_PAGE_API_KEY', SERVICE_KEY);
			meAnswer = () => jsonResponse(200, keyMe());
			await poli('--env', 'staging');
			expect(errors).toEqual([]);
			expect(process.exitCode).toBeUndefined();
			expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
				`${API_URL}/v1/me`,
				`${API_URL}/v1/projects/invoices/publish`,
			]);
			const headers = (publishCalls()[0][1] as RequestInit).headers as Record<string, string>;
			expect(headers.Authorization).toBe(`Bearer ${SERVICE_KEY}`);
			expect('X-Poli-Org-Id' in headers).toBe(false);
			expect(logs).toContain('  Auth:    POLI_PAGE_API_KEY');
		});

		it('with a session and a key, publishes with the key and says so', async () => {
			setTTY(true, true);
			vi.stubEnv('POLI_PAGE_API_KEY', SERVICE_KEY);
			meAnswer = () => jsonResponse(200, keyMe());
			await poli('--env', 'staging');
			expect(errors).toEqual([]);
			const headers = (publishCalls()[0][1] as RequestInit).headers as Record<string, string>;
			expect(headers.Authorization).toBe(`Bearer ${SERVICE_KEY}`);
			expect(logs).toContain('  Auth:    POLI_PAGE_API_KEY');
		});

		it('CI=true without --yes does not publish to a protected environment (exit 2)', async () => {
			setTTY(false, false);
			vi.stubEnv('CI', 'true');
			await poli('--env', 'live');
			expect(confirmMock).not.toHaveBeenCalled();
			expect(process.exitCode).toBe(ExitCode.INVALID_USAGE);
			expect(errors.join('\n')).toMatch(/--yes/);
			expect(publishCalls()).toHaveLength(0);
		});

		it('a standard key: the reason on stderr, exit 5, no publish call', async () => {
			setTTY(true, true);
			await rm(fakeHome, { recursive: true, force: true });
			vi.stubEnv('POLI_PAGE_API_KEY', SERVICE_KEY);
			meAnswer = () => jsonResponse(200, keyMe({ keyType: 'standard', role: null }));
			await poli('--env', 'staging');
			expect(process.exitCode).toBe(ExitCode.NOT_AUTHORIZED);
			expect(errors).toEqual([
				'Standard API keys can only render. Use a service key or `poli login`.',
			]);
			expect(publishCalls()).toHaveLength(0);
		});

		it('asks before publishing to a protected environment when stdin and stdout are TTYs', async () => {
			setTTY(true, true);
			confirmMock.mockResolvedValue(true);
			await poli('--env', 'live');
			expect(confirmMock).toHaveBeenCalledWith({
				message: '"live" is a protected environment. Publish to it?',
				default: false,
			});
			expect(publishCalls()).toHaveLength(1);
		});

		it.each([
			['stdin', false, true],
			['stdout', true, false],
		])(
			'does not prompt when %s is not a TTY: a protected environment needs --yes (exit 2)',
			async (_stream, stdin, stdout) => {
				setTTY(stdin, stdout);
				await poli('--env', 'live');
				expect(confirmMock).not.toHaveBeenCalled();
				expect(process.exitCode).toBe(ExitCode.INVALID_USAGE);
				expect(errors.join('\n')).toMatch(/--yes/);
				expect(publishCalls()).toHaveLength(0);
			}
		);
	});
});
