import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeUnlinked, executeInitStarter } from '../../src/commands/init.js';
import { createProgram } from '../../src/program.js';
import { seedSession } from '../helpers/session.js';
import { fakeKeyring } from '../helpers/fake-keyring.js';
import { isLinkConfirmed } from '../../src/cloud-link.js';
import { readBases, writeBases } from '../../src/draft-bases.js';
import { MANIFEST_FILENAME } from '../../src/constants.js';
import { errorToExitCode } from '../../src/exit-codes.js';
import type { ApiClient } from '../../src/api-client.js';
import type { Fetcher } from '../../src/template-importer.js';
import { createFakeApiClient } from '../helpers/fake-api-client.js';
import { stubHome } from '../helpers/fake-home.js';

const STARTER_MANIFEST = {
	project: { name: 'getting-started', version: '1.0.0', description: 'The starter' },
	engine: { paginationOptions: { orphanThreshold: 0.08 } },
	templates: [{ name: 'welcome', template: 'welcome.html', mock: 'welcome.json' }],
	fonts: [{ family: 'Inter', src: 'fonts/inter-400.woff2', weight: 400, style: 'normal' }],
	// Not a UUID: the starter's cloud block is someone else's, and dropped unread.
	cloud: { orgSlug: 'someone-else', projectId: 'proj_foreign' },
};

// Files of `getting-started/` in the source repo, keyed by repo path.
const SOURCE_FILES: Record<string, string> = {
	'getting-started/poli-page.json': JSON.stringify(STARTER_MANIFEST),
	'getting-started/tailwind.css': "@import 'tailwindcss';\n",
	'getting-started/.gitignore': 'output/\n',
	'getting-started/assets/fonts/inter-400.woff2': 'FONTDATA',
	'getting-started/assets/images/logo.svg': '<svg/>',
	'getting-started/templates/welcome/welcome.html': '<h1>{{ title }}</h1>',
	'getting-started/templates/welcome/welcome.json': '{"title":"Hi"}',
	// Import metadata of the templates repo, not part of a project.
	'getting-started/templates/welcome/manifest.json': '{}',
	'getting-started/templates/welcome/welcome.css': "@import 'tailwindcss';\n",
	'getting-started/templates/welcome/extra.css': '.extra {}',
	'showcase/templates/invoice/invoice.html': '<div/>',
};

const TREE_URL = 'https://api.github.com/repos/poli-page/templates/git/trees/main?recursive=1';

function makeFetcher(requested: string[], extraFiles: Record<string, string> = {}): Fetcher {
	const files = { ...SOURCE_FILES, ...extraFiles };
	return async (url: string) => {
		requested.push(url);
		if (url === TREE_URL) {
			const tree = [
				{ path: 'getting-started', type: 'tree' },
				...Object.keys(files).map((path) => ({ path, type: 'blob' })),
			];
			return new Response(JSON.stringify({ tree, truncated: false }), { status: 200 });
		}
		const m = url.match(
			/^https:\/\/raw\.githubusercontent\.com\/poli-page\/templates\/main\/(.+)$/
		);
		const content = m ? files[m[1]] : undefined;
		if (content === undefined) return new Response('not found', { status: 404 });
		return new Response(content, { status: 200 });
	};
}

// Only the two read routes the link step needs; any other API call
// (pull, download, create…) fails the test.
function makeClient(
	projects: Array<{ id: string; name: string; slug: string; access?: string; role?: string }>,
	orgs = [{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' }],
	calls: string[] = []
): ApiClient {
	return createFakeApiClient({
		getOrganizations: async () => {
			calls.push('getOrganizations');
			return orgs;
		},
		listProjects: async () => {
			calls.push('listProjects');
			return projects;
		},
	});
}

describe('poli init --starter', () => {
	let tempDir: string;
	let fakeHome: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), 'poli-init-starter-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-home-'));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
	});

	async function login() {
		await seedSession(
			{ session: 'sess', user: { id: 'u', name: 'X', email: 'x@x.com' } },
			fakeHome
		);
	}

	async function readWrittenManifest(dir: string) {
		return JSON.parse(await readFile(join(dir, MANIFEST_FILENAME), 'utf-8'));
	}

	it('writes the full starter into ./getting-started by default', async () => {
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient([]),
		});

		const dir = join(tempDir, 'getting-started');
		expect(result.projectDir).toBe(dir);
		expect(await readFile(join(dir, 'tailwind.css'), 'utf-8')).toContain('tailwindcss');
		expect(await readFile(join(dir, '.gitignore'), 'utf-8')).toBe('output/\n');
		expect(await readFile(join(dir, 'assets/fonts/inter-400.woff2'), 'utf-8')).toBe('FONTDATA');
		expect(await readFile(join(dir, 'assets/images/logo.svg'), 'utf-8')).toBe('<svg/>');
		expect(await readFile(join(dir, 'templates/welcome/welcome.html'), 'utf-8')).toBe(
			'<h1>{{ title }}</h1>'
		);
		expect(await readFile(join(dir, 'templates/welcome/welcome.json'), 'utf-8')).toBe(
			'{"title":"Hi"}'
		);
		await expect(stat(join(dir, 'templates/welcome/manifest.json'))).rejects.toThrow();
		// The copy of tailwind.css stays out, a style sheet of its own does not.
		await expect(stat(join(dir, 'templates/welcome/welcome.css'))).rejects.toThrow();
		await stat(join(dir, 'templates/welcome/extra.css'));
		await expect(stat(join(dir, 'templates/invoice'))).rejects.toThrow();
	});

	it('writes into the given directory', async () => {
		const result = await executeInitStarter('getting-started', 'my-start', {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient([]),
		});
		expect(result.projectDir).toBe(join(tempDir, 'my-start'));
		await stat(join(tempDir, 'my-start', 'templates/welcome/welcome.html'));
	});

	it("links to the org's existing getting-started project when logged in", async () => {
		await login();
		const calls: string[] = [];
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient(
				[
					{
						id: 'c9bf9e57-1685-4c89-bafb-ff5af830be8a',
						name: 'Invoices',
						slug: 'invoices',
					},
					{
						id: '886313e1-3b8a-4372-9b90-0c9aee199e5d',
						name: 'Getting started',
						slug: 'getting-started',
					},
				],
				undefined,
				calls
			),
		});

		expect(result.link).toEqual({ status: 'linked', orgSlug: 'acme' });
		const manifest = await readWrittenManifest(result.projectDir);
		expect(manifest.cloud).toEqual({
			orgSlug: 'acme',
			orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
			projectSlug: 'getting-started',
			projectId: '886313e1-3b8a-4372-9b90-0c9aee199e5d',
		});
		expect(manifest.project).toEqual({ name: 'getting-started', description: 'The starter' });
		expect(manifest.templates).toEqual(STARTER_MANIFEST.templates);
		expect(manifest.fonts).toEqual(STARTER_MANIFEST.fonts);
		expect(new Set(calls)).toEqual(new Set(['getOrganizations', 'listProjects']));
		// The user chose this link: dev syncs it with no prompt.
		expect(
			await isLinkConfirmed(
				result.projectDir,
				'886313e1-3b8a-4372-9b90-0c9aee199e5d',
				fakeHome
			)
		).toBe(true);
	});

	it('init --starter forgets bases so the next sync reconciles', async () => {
		await login();
		const projectId = '886313e1-3b8a-4372-9b90-0c9aee199e5d';
		const dir = join(tempDir, 'getting-started');
		await mkdir(dir);
		// What an earlier clone or link of this folder left: bases of other files.
		const hash = 'c'.repeat(64);
		await writeBases(
			dir,
			projectId,
			{ 'tailwind.css': { server: hash, local: hash } },
			fakeHome
		);

		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient([
				{ id: projectId, name: 'Getting started', slug: 'getting-started' },
			]),
		});

		expect(result.link.status).toBe('linked');
		expect(await isLinkConfirmed(dir, projectId, fakeHome)).toBe(true);
		expect(await readBases(dir, projectId, fakeHome)).toBeNull();
	});

	it('records no confirmed link when it does not link', async () => {
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient([]),
		});
		expect(result.link.status).toBe('unlinked');
		await expect(stat(join(fakeHome, '.polipage', 'links.json'))).rejects.toThrow(/ENOENT/);
	});

	it('refuses a session issued by another API origin, before any call', async () => {
		vi.stubEnv('POLI_API_URL', '');
		await seedSession(
			{
				origin: 'https://api.other.poli.page',
				session: 'sess',
				user: { id: 'u', name: 'X', email: 'x@x.com' },
			},
			fakeHome
		);
		const calls: string[] = [];
		await expect(
			executeInitStarter('getting-started', undefined, {
				cwd: tempDir,
				homeDir: fakeHome,
				fetcher: makeFetcher([]),
				apiClient: makeClient([], undefined, calls),
			})
		).rejects.toThrow(/issued by https:\/\/api\.other\.poli\.page/);
		expect(calls).toEqual([]);
		vi.unstubAllEnvs();
	});

	it('writes the starter unlinked when logged out', async () => {
		const calls: string[] = [];
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient([], undefined, calls),
		});

		expect(result.link).toEqual({ status: 'unlinked', reason: 'not-logged-in' });
		const manifest = await readWrittenManifest(result.projectDir);
		expect(manifest.cloud).toBeUndefined();
		expect(manifest.project.version).toBeUndefined();
		expect(calls).toEqual([]);
	});

	it('writes the starter unlinked when the keychain entry the file names is gone (a logout from the editor)', async () => {
		await login();
		fakeKeyring.entries.clear();
		const calls: string[] = [];
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient([], undefined, calls),
		});

		expect(result.link).toEqual({ status: 'unlinked', reason: 'not-logged-in' });
		expect(calls).toEqual([]);
	});

	it('writes the starter unlinked when the org has no getting-started project', async () => {
		await login();
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient([
				{ id: 'c9bf9e57-1685-4c89-bafb-ff5af830be8a', name: 'Invoices', slug: 'invoices' },
			]),
		});

		expect(result.link).toEqual({ status: 'unlinked', reason: 'no-project', orgSlug: 'acme' });
		const manifest = await readWrittenManifest(result.projectDir);
		expect(manifest.cloud).toBeUndefined();
		expect(manifest.project.version).toBeUndefined();
	});

	it('init --starter refuses a viewer getting-started project', async () => {
		await login();
		const err = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient([
				{
					id: '886313e1-3b8a-4372-9b90-0c9aee199e5d',
					name: 'Getting started',
					slug: 'getting-started',
					access: 'restricted',
					role: 'viewer',
				},
			]),
		}).catch((e: unknown) => e);

		expect((err as Error).message).toBe(
			'You are a viewer on "acme/getting-started": linking syncs this folder to its draft, which needs the developer role. Ask a maintainer of the project, or an owner or admin of the organization, for it.'
		);
		expect(errorToExitCode(err)).toBe(5);
		// Refused before the first write: no folder, so nothing is left linked.
		await expect(stat(join(tempDir, 'getting-started'))).rejects.toThrow();
	});

	it('uses --org when the user belongs to several organizations', async () => {
		await login();
		const orgs = [
			{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
			{ id: 'a2c4e6f8-1b3d-4f5a-8c7e-9d0b2a4c6e81', name: 'Beta', slug: 'beta' },
		];
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			org: 'beta',
			fetcher: makeFetcher([]),
			apiClient: makeClient(
				[
					{
						id: '886313e1-3b8a-4372-9b90-0c9aee199e5d',
						name: 'GS',
						slug: 'getting-started',
					},
				],
				orgs
			),
		});

		expect(result.link).toEqual({ status: 'linked', orgSlug: 'beta' });
		expect((await readWrittenManifest(result.projectDir)).cloud.orgId).toBe(
			'a2c4e6f8-1b3d-4f5a-8c7e-9d0b2a4c6e81'
		);
	});

	it('asks which organization to use when there are several and no --org', async () => {
		await login();
		const orgs = [
			{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
			{ id: 'a2c4e6f8-1b3d-4f5a-8c7e-9d0b2a4c6e81', name: 'Beta', slug: 'beta' },
		];
		const offered: string[] = [];
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient(
				[
					{
						id: '886313e1-3b8a-4372-9b90-0c9aee199e5d',
						name: 'GS',
						slug: 'getting-started',
					},
				],
				orgs
			),
			selectOrg: async (choices) => {
				offered.push(...choices.map((o) => o.slug));
				return 'beta';
			},
		});

		expect(offered).toEqual(['acme', 'beta']);
		expect(result.link).toEqual({ status: 'linked', orgSlug: 'beta' });
	});

	it('stays unlinked when there are several organizations and nobody to ask', async () => {
		await login();
		const orgs = [
			{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
			{ id: 'a2c4e6f8-1b3d-4f5a-8c7e-9d0b2a4c6e81', name: 'Beta', slug: 'beta' },
		];
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient(
				[
					{
						id: '886313e1-3b8a-4372-9b90-0c9aee199e5d',
						name: 'GS',
						slug: 'getting-started',
					},
				],
				orgs
			),
		});

		expect(result.link).toEqual({ status: 'unlinked', reason: 'several-orgs' });
		expect((await readWrittenManifest(result.projectDir)).cloud).toBeUndefined();
	});

	it('rejects an unknown --org', async () => {
		await login();
		await expect(
			executeInitStarter('getting-started', undefined, {
				cwd: tempDir,
				homeDir: fakeHome,
				org: 'nope',
				fetcher: makeFetcher([]),
				apiClient: makeClient([]),
			})
		).rejects.toThrow(/Organization "nope" not found/);
	});

	it('fetches only from the public templates repo', async () => {
		await login();
		const requested: string[] = [];
		await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			noCache: true,
			fetcher: makeFetcher(requested),
			apiClient: makeClient([
				{ id: '886313e1-3b8a-4372-9b90-0c9aee199e5d', name: 'GS', slug: 'getting-started' },
			]),
		});

		expect(requested.length).toBeGreaterThan(1);
		for (const url of requested) {
			expect(
				url === TREE_URL ||
					url.startsWith(
						'https://raw.githubusercontent.com/poli-page/templates/main/getting-started/'
					)
			).toBe(true);
		}
	});

	it('refuses a non-empty target directory', async () => {
		const dir = join(tempDir, 'getting-started');
		await mkdir(dir);
		await writeFile(join(dir, 'keep.txt'), 'mine');

		await expect(
			executeInitStarter('getting-started', undefined, {
				cwd: tempDir,
				homeDir: fakeHome,
				fetcher: makeFetcher([]),
				apiClient: makeClient([]),
			})
		).rejects.toThrow(/not empty.*--force/);
		expect(await readFile(join(dir, 'keep.txt'), 'utf-8')).toBe('mine');
		await expect(stat(join(dir, MANIFEST_FILENAME))).rejects.toThrow();
	});

	it('writes into a non-empty target directory with --force', async () => {
		const dir = join(tempDir, 'getting-started');
		await mkdir(dir);
		await writeFile(join(dir, 'keep.txt'), 'mine');

		await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			force: true,
			fetcher: makeFetcher([]),
			apiClient: makeClient([]),
		});
		await stat(join(dir, MANIFEST_FILENAME));
	});

	it('accepts an existing empty target directory', async () => {
		await mkdir(join(tempDir, 'getting-started'));
		const result = await executeInitStarter('getting-started', undefined, {
			cwd: tempDir,
			homeDir: fakeHome,
			fetcher: makeFetcher([]),
			apiClient: makeClient([]),
		});
		await stat(join(result.projectDir, MANIFEST_FILENAME));
	});

	it('rejects a starter the source does not have', async () => {
		await expect(
			executeInitStarter('nope', undefined, {
				cwd: tempDir,
				homeDir: fakeHome,
				fetcher: makeFetcher([]),
				apiClient: makeClient([]),
			})
		).rejects.toThrow(/Unknown starter "nope"/);
		await expect(stat(join(tempDir, 'nope'))).rejects.toThrow();
	});

	// A backslash is a separator on Windows only: there the cache path could
	// climb into another source's cache while the URL stays in this repo.
	it.each([
		'assets/../../escaped.txt',
		'a\\..\\..\\..\\..\\..\\poli-page\\templates\\main\\index.json',
		'assets//x.svg',
		'assets/./x.svg',
		'assets/x?.svg',
	])(
		'refuses the source tree path %s before fetching any file, writing nothing',
		async (badPath) => {
			const target = join(tempDir, 'out');
			const requested: string[] = [];
			await expect(
				executeInitStarter('getting-started', target, {
					cwd: tempDir,
					homeDir: fakeHome,
					fetcher: makeFetcher(requested, { [`getting-started/${badPath}`]: 'PWNED' }),
					apiClient: makeClient([]),
				})
			).rejects.toThrow(/Unsafe path .* in starter "getting-started"/);
			expect(requested).toEqual([TREE_URL]);
			expect(await readdir(fakeHome)).toEqual([]);
			expect(await readdir(tempDir)).toEqual([]);
		}
	);

	it('refuses, with --force, a starter file planted as a symlink inside the project, writing nothing', async () => {
		const target = join(tempDir, 'out');
		await mkdir(target);
		await writeFile(join(target, 'keep.txt'), 'KEEP');
		await mkdir(join(target, 'templates', 'welcome'), { recursive: true });
		await symlink(
			join(target, 'keep.txt'),
			join(target, 'templates', 'welcome', 'welcome.html')
		);
		await expect(
			executeInitStarter('getting-started', target, {
				cwd: tempDir,
				homeDir: fakeHome,
				force: true,
				fetcher: makeFetcher([]),
				apiClient: makeClient([]),
			})
		).rejects.toThrow(/symlink/);
		expect(await readFile(join(target, 'keep.txt'), 'utf-8')).toBe('KEEP');
		expect((await readdir(target, { recursive: true })).sort()).toEqual([
			'keep.txt',
			'templates',
			'templates/welcome',
			'templates/welcome/welcome.html',
		]);
	});

	it('refuses, with --force, a poli-page.json symlinked inside the project, writing nothing', async () => {
		const target = join(tempDir, 'out');
		await mkdir(target);
		await writeFile(join(target, 'keep.txt'), 'KEEP');
		await symlink(join(target, 'keep.txt'), join(target, MANIFEST_FILENAME));
		await expect(
			executeInitStarter('getting-started', target, {
				cwd: tempDir,
				homeDir: fakeHome,
				force: true,
				fetcher: makeFetcher([]),
				apiClient: makeClient([]),
			})
		).rejects.toThrow(/symlink/);
		expect(await readFile(join(target, 'keep.txt'), 'utf-8')).toBe('KEEP');
		expect((await readdir(target)).sort()).toEqual(['keep.txt', MANIFEST_FILENAME]);
	});

	it('refuses, with --force, a poli-page.json symlinked out of the project, writing nothing', async () => {
		const target = join(tempDir, 'out');
		const outsideFile = join(tempDir, 'outside.json');
		await writeFile(outsideFile, 'OUTSIDE');
		await mkdir(target);
		await symlink(outsideFile, join(target, MANIFEST_FILENAME));
		await expect(
			executeInitStarter('getting-started', target, {
				cwd: tempDir,
				homeDir: fakeHome,
				force: true,
				fetcher: makeFetcher([]),
				apiClient: makeClient([]),
			})
		).rejects.toThrow(/outside/);
		expect(await readFile(outsideFile, 'utf-8')).toBe('OUTSIDE');
		expect(await readdir(target)).toEqual([MANIFEST_FILENAME]);
	});

	it.each(['../getting-started', 'getting-started/templates', '.', ''])(
		'rejects %j: a starter is one top-level folder of the source',
		async (starter) => {
			const requested: string[] = [];
			await expect(
				executeInitStarter(starter, join(tempDir, 'out'), {
					cwd: tempDir,
					homeDir: fakeHome,
					fetcher: makeFetcher(requested),
					apiClient: makeClient([]),
				})
			).rejects.toThrow(/Invalid starter name/);
			expect(requested).toEqual([]);
			await expect(stat(join(tempDir, 'out'))).rejects.toThrow();
		}
	);
});

describe('poli init --starter: command output', () => {
	it('says how to link for each unlinked reason', () => {
		expect(
			describeUnlinked({ status: 'unlinked', reason: 'not-logged-in' }, 'getting-started')
		).toBe(
			'Not linked: you are not logged in. Run `poli login`, then `poli link` in the project.'
		);
		expect(describeUnlinked({ status: 'unlinked', reason: 'no-org' }, 'getting-started')).toBe(
			'Not linked: your account has no organization yet. Create one in the dashboard, then run `poli link`.'
		);
		expect(
			describeUnlinked({ status: 'unlinked', reason: 'several-orgs' }, 'getting-started')
		).toBe(
			'Not linked: you belong to several organizations. Re-run with `--org <slug>`, or run `poli link --org <slug>` in the project.'
		);
		expect(
			describeUnlinked(
				{ status: 'unlinked', reason: 'no-project', orgSlug: 'acme' },
				'getting-started'
			)
		).toBe(
			'Not linked: organization "acme" has no "getting-started" project. Run `poli link` in the project to link it.'
		);
	});

	describe('usage errors', () => {
		let savedExitCode: typeof process.exitCode;
		let errors: string[];

		beforeEach(() => {
			savedExitCode = process.exitCode;
			process.exitCode = undefined;
			errors = [];
			vi.spyOn(console, 'error').mockImplementation((msg: unknown) => {
				errors.push(String(msg));
			});
		});

		afterEach(() => {
			process.exitCode = savedExitCode;
			vi.restoreAllMocks();
		});

		it('refuses --starter with --with-template (exit 2)', async () => {
			await createProgram().parseAsync(
				['init', '--starter', 'getting-started', '--with-template', 'showcase/invoice'],
				{ from: 'user' }
			);
			expect(process.exitCode).toBe(2);
			expect(errors.join('\n')).toContain(
				'--starter cannot be combined with --with-template'
			);
		});

		it('refuses a bare `poli init` without a name (exit 2)', async () => {
			await createProgram().parseAsync(['init'], { from: 'user' });
			expect(process.exitCode).toBe(2);
			expect(errors.join('\n')).toContain('Missing project name');
		});
	});

	describe('printed result', () => {
		let tempDir: string;
		let fakeHome: string;
		let logs: string[];

		beforeEach(async () => {
			tempDir = await mkdtemp(join(tmpdir(), 'poli-init-starter-json-'));
			fakeHome = await mkdtemp(join(tmpdir(), 'poli-home-'));
			stubHome(fakeHome);
			vi.stubGlobal('fetch', makeFetcher([]));
			logs = [];
			vi.spyOn(console, 'log').mockImplementation((msg: unknown = '') => {
				logs.push(String(msg));
			});
		});

		afterEach(async () => {
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
			await rm(tempDir, { recursive: true, force: true });
			await rm(fakeHome, { recursive: true, force: true });
		});

		it('prints the result as JSON', async () => {
			const dir = join(tempDir, 'gs');
			await createProgram().parseAsync(
				['init', '--starter', 'getting-started', dir, '--json', '--no-cache'],
				{ from: 'user' }
			);

			expect(JSON.parse(logs.join('\n'))).toEqual({
				starter: 'getting-started',
				projectDir: dir,
				link: { status: 'unlinked', reason: 'not-logged-in' },
			});
			await stat(join(dir, MANIFEST_FILENAME));
		});

		it('reports a failure on stderr with exit 1 and prints nothing on stdout', async () => {
			const dir = join(tempDir, 'gs');
			await mkdir(dir);
			await writeFile(join(dir, 'keep.txt'), 'mine');
			const errors: string[] = [];
			vi.spyOn(console, 'error').mockImplementation((msg: unknown) => {
				errors.push(String(msg));
			});
			const savedExitCode = process.exitCode;
			process.exitCode = undefined;
			try {
				await createProgram().parseAsync(
					['init', '--starter', 'getting-started', dir, '--no-cache'],
					{ from: 'user' }
				);
				expect(process.exitCode).toBe(1);
			} finally {
				process.exitCode = savedExitCode;
			}

			expect(errors.join('\n')).toContain('is not empty');
			expect(logs).toEqual([]);
		});

		it('ends with next steps that use registered commands', async () => {
			const savedTty = process.stdout.isTTY;
			Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
			try {
				await createProgram().parseAsync(
					['init', '--starter', 'getting-started', join(tempDir, 'gs'), '--no-cache'],
					{ from: 'user' }
				);
			} finally {
				Object.defineProperty(process.stdout, 'isTTY', {
					value: savedTty,
					configurable: true,
				});
			}

			const output = logs.join('\n');
			expect(output).toContain('poli dev --no-preview');
			expect(output).not.toContain('poli watch');
			expect(output).toContain('poli publish --env sandbox');
			expect(output).not.toContain('poli push');
		});
	});
});
