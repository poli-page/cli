import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProgram } from '../../src/program.js';
import { seedSession } from '../helpers/session.js';
import { MANIFEST_FILENAME } from '../../src/constants.js';
import { stubHome } from '../helpers/fake-home.js';
import type { PatchFilesBody } from '../../src/api-client.js';

const { confirmMock, selectMock } = vi.hoisted(() => ({
	confirmMock: vi.fn(),
	selectMock: vi.fn(),
}));
vi.mock('@inquirer/prompts', () => ({ confirm: confirmMock, select: selectMock }));

const API_URL = 'https://api.poli.page';

/** The created project's empty draft, and its first sync, as the API answers them. */
function draftAnswer(url: string, init?: RequestInit): Response | null {
	if (!/\/projects\/[^/]+\/files(\?|$)/.test(url)) return null;
	if (init?.method !== 'PATCH') return Response.json({ files: [] });
	const body = JSON.parse(String(init.body)) as PatchFilesBody;
	const files = [...body.added, ...body.modified].map((e) => ({
		path: e.path,
		sha256: createHash('sha256')
			.update(Buffer.from(e.content, e.encoding === 'base64' ? 'base64' : 'utf8'))
			.digest('hex'),
	}));
	return Response.json({ syncedAt: '2026-12-16T10:00:00.000Z', files });
}

// `poli dev`, with or without the preview, asks about an unconfirmed link only when someone can answer.
describe('poli dev on a folder whose link is not confirmed', () => {
	let projectDir: string;
	let fakeHome: string;
	let savedExitCode: typeof process.exitCode;
	let savedTTY: { stdin: boolean | undefined; stdout: boolean | undefined };

	function jsonResponse(body: unknown) {
		return new Response(JSON.stringify(body), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	}

	beforeEach(async () => {
		projectDir = await mkdtemp(join(tmpdir(), 'poli-dev-link-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-dev-link-home-'));
		await writeFile(
			join(projectDir, MANIFEST_FILENAME),
			JSON.stringify({
				project: { name: 'demo' },
				cloud: {
					orgSlug: 'acme',
					orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
					projectSlug: 'demo',
					projectId: '8274f64d-4ea2-4f96-b596-5727a7b17268',
				},
				templates: [],
			})
		);
		await seedSession(
			{ session: 'sess', user: { id: 'u', name: 'X', email: 'x@x.com' } },
			fakeHome
		);
		stubHome(fakeHome);
		vi.stubEnv('POLI_API_URL', API_URL);
		vi.stubEnv('POLI_PAGE_API_KEY', '');
		vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				if (url === `${API_URL}/api/organizations`) {
					return jsonResponse([
						{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
					]);
				}
				if (
					url ===
					`${API_URL}/api/organizations/0e89d99e-1516-4b48-baa1-f49e660ad1c1/projects`
				) {
					return jsonResponse([
						{ id: '8274f64d-4ea2-4f96-b596-5727a7b17268', name: 'Demo', slug: 'demo' },
					]);
				}
				return new Response('unexpected', { status: 500 });
			})
		);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(console, 'log').mockImplementation(() => {});
		savedExitCode = process.exitCode;
		process.exitCode = undefined;
		savedTTY = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
		confirmMock.mockReset();
	});

	afterEach(async () => {
		process.stdin.isTTY = savedTTY.stdin as true;
		process.stdout.isTTY = savedTTY.stdout as true;
		process.exitCode = savedExitCode;
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		await rm(projectDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
	});

	function poliDev() {
		return createProgram().parseAsync(['dev', '--no-open'], { from: 'user' });
	}

	function poliDevNoPreview() {
		return createProgram().parseAsync(['dev', '--no-preview'], { from: 'user' });
	}

	it('asks in a terminal, naming the organization and project', async () => {
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;
		confirmMock.mockResolvedValue(false);

		await poliDev();

		expect(confirmMock).toHaveBeenCalledTimes(1);
		expect(confirmMock.mock.calls[0][0].message).toMatch(
			/project "Demo" \(demo\) of organization "Acme" \(acme\)/
		);
		expect(process.exitCode).toBe(1);
	});

	it('refuses with exit 2, without asking, when stdin is not a TTY', async () => {
		process.stdin.isTTY = false as true;
		process.stdout.isTTY = true;

		await poliDev();

		expect(confirmMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(2);
	});

	it('refuses with exit 2, without asking, when stdout is piped', async () => {
		process.stdin.isTTY = true;
		process.stdout.isTTY = false as true;

		await poliDev();

		expect(confirmMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(2);
	});

	it('--no-preview asks in a terminal, and stops when the answer is no', async () => {
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;
		confirmMock.mockResolvedValue(false);

		await poliDevNoPreview();

		expect(confirmMock).toHaveBeenCalledTimes(1);
		expect(process.exitCode).toBe(1);
	});

	it('--no-preview refuses with exit 2, without asking, when stdin is not a TTY', async () => {
		process.stdin.isTTY = false as true;
		process.stdout.isTTY = true;

		await poliDevNoPreview();

		expect(confirmMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(2);
	});
});

// `poli link` adopts a project of the same slug only when the user says so.
describe('poli link when the organization already has the project', () => {
	let projectDir: string;
	let fakeHome: string;
	let savedExitCode: typeof process.exitCode;
	let savedTTY: { stdin: boolean | undefined; stdout: boolean | undefined };
	let createCalled: boolean;

	function jsonResponse(body: unknown) {
		return new Response(JSON.stringify(body), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	}

	beforeEach(async () => {
		projectDir = await mkdtemp(join(tmpdir(), 'poli-link-existing-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-link-existing-home-'));
		await writeFile(
			join(projectDir, MANIFEST_FILENAME),
			JSON.stringify({ project: { name: 'demo' }, templates: [] })
		);
		await seedSession(
			{ session: 'sess', user: { id: 'u', name: 'X', email: 'x@x.com' } },
			fakeHome
		);
		stubHome(fakeHome);
		vi.stubEnv('POLI_API_URL', API_URL);
		vi.stubEnv('POLI_PAGE_API_KEY', '');
		vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
		createCalled = false;
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: RequestInit) => {
				const draft = draftAnswer(url, init);
				if (draft) return draft;
				if (url === `${API_URL}/api/organizations`) {
					return jsonResponse([
						{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
					]);
				}
				if (
					url ===
					`${API_URL}/api/organizations/0e89d99e-1516-4b48-baa1-f49e660ad1c1/projects`
				) {
					if (init?.method === 'POST') {
						createCalled = true;
						return jsonResponse({ id: 'proj_new' });
					}
					return jsonResponse([
						{ id: '8274f64d-4ea2-4f96-b596-5727a7b17268', name: 'Demo', slug: 'demo' },
					]);
				}
				return new Response('unexpected', { status: 500 });
			})
		);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(console, 'log').mockImplementation(() => {});
		savedExitCode = process.exitCode;
		process.exitCode = undefined;
		savedTTY = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
		confirmMock.mockReset();
		selectMock.mockReset();
		selectMock.mockResolvedValue('acme');
	});

	afterEach(async () => {
		process.stdin.isTTY = savedTTY.stdin as true;
		process.stdout.isTTY = savedTTY.stdout as true;
		process.exitCode = savedExitCode;
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		await rm(projectDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
	});

	function poliLink(...args: string[]) {
		return createProgram().parseAsync(['link', ...args], { from: 'user' });
	}

	async function readCloud() {
		const manifest = JSON.parse(await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8'));
		return manifest.cloud;
	}

	it('asks in a terminal, and leaves the folder unlinked on no', async () => {
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;
		confirmMock.mockResolvedValue(false);

		await poliLink();

		expect(confirmMock).toHaveBeenCalledTimes(1);
		expect(confirmMock.mock.calls[0][0].message).toMatch(
			/project "Demo" \(demo\) of organization "Acme" \(acme\)/
		);
		expect(process.exitCode).toBe(1);
		expect(await readCloud()).toBeUndefined();
		expect(createCalled).toBe(false);
	});

	it('shows server names on one line in the organization picker and the question', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				if (url === `${API_URL}/api/organizations`) {
					return jsonResponse([
						{
							id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
							name: 'Ac\nme\u001b[2J',
							slug: 'ac\rme',
						},
						{
							id: '5b1f1c1e-9a43-4a8e-bb3a-0f6c2d9e7a10',
							name: 'Globex',
							slug: 'globex',
						},
					]);
				}
				return jsonResponse([
					{
						id: '8274f64d-4ea2-4f96-b596-5727a7b17268',
						name: 'De\nmo\u0007',
						slug: 'demo',
					},
				]);
			})
		);
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;
		selectMock.mockResolvedValue('ac\rme');
		confirmMock.mockResolvedValue(false);

		await poliLink();

		expect(selectMock.mock.calls[0][0].choices).toEqual([
			{ name: 'Ac me [2J (ac me)', value: 'ac\rme' },
			{ name: 'Globex (globex)', value: 'globex' },
		]);
		expect(confirmMock.mock.calls[0][0].message).toMatch(
			/^Link this folder to the existing project "De mo" \(demo\) of organization "Ac me \[2J" \(ac me\)\? [^\p{Cc}]+$/u
		);
	});

	it('names a server slug with control characters on one line once linked', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: RequestInit) => {
				const draft = draftAnswer(url, init);
				if (draft) return draft;
				if (url === `${API_URL}/api/organizations`) {
					return jsonResponse([
						{
							id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
							name: 'Acme',
							slug: 'ac\nme\u001b[2J',
						},
					]);
				}
				return jsonResponse(
					init?.method === 'POST' ? { id: '5c1e3d8a-2b4f-4e6a-9c8d-7f0a1b2c3d4e' } : []
				);
			})
		);
		const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		selectMock.mockResolvedValue('ac\nme\u001b[2J');

		await poliLink();

		expect(process.exitCode).toBeUndefined();
		const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
		expect(written).toContain('Project linked to ac me [2J');
		expect(written).not.toMatch(/ac\nme|\u001b\[2J/);
	});

	it('links on yes', async () => {
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;
		confirmMock.mockResolvedValue(true);

		await poliLink();

		expect(process.exitCode).toBeUndefined();
		expect((await readCloud()).projectId).toBe('8274f64d-4ea2-4f96-b596-5727a7b17268');
	});

	it.each([
		['stdin', () => (process.stdin.isTTY = false as true)],
		['stdout', () => (process.stdout.isTTY = false as true)],
	])('refuses with exit 2, without asking or writing, when %s is not a TTY', async (_, pipe) => {
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;
		pipe();

		await poliLink();

		expect(confirmMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(2);
		expect(await readCloud()).toBeUndefined();
	});

	it('links without asking with --existing', async () => {
		process.stdin.isTTY = false as true;
		process.stdout.isTTY = false as true;

		await poliLink('--existing');

		expect(confirmMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
		expect((await readCloud()).projectId).toBe('8274f64d-4ea2-4f96-b596-5727a7b17268');
		expect(createCalled).toBe(false);
	});
});

// `poli link` picks the organization from `--org`, the only one, or the prompt.
describe('poli link choosing the organization', () => {
	const ACME = { id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' };
	const GLOBEX = { id: '5b1f1c1e-9a43-4a8e-bb3a-0f6c2d9e7a10', name: 'Globex', slug: 'globex' };
	let projectDir: string;
	let fakeHome: string;
	let savedExitCode: typeof process.exitCode;
	let savedTTY: { stdin: boolean | undefined; stdout: boolean | undefined };
	let errors: string[];

	function jsonResponse(body: unknown) {
		return new Response(JSON.stringify(body), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	}

	function serveOrganizations(orgs: (typeof ACME)[]) {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: RequestInit) => {
				const draft = draftAnswer(url, init);
				if (draft) return draft;
				if (url === `${API_URL}/api/organizations`) return jsonResponse(orgs);
				const projectsOf = orgs.map((o) => `${API_URL}/api/organizations/${o.id}/projects`);
				if (projectsOf.includes(url)) {
					const created = { id: '8274f64d-4ea2-4f96-b596-5727a7b17268' };
					return jsonResponse(init?.method === 'POST' ? created : []);
				}
				return new Response('unexpected', { status: 500 });
			})
		);
	}

	beforeEach(async () => {
		projectDir = await mkdtemp(join(tmpdir(), 'poli-link-org-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-link-org-home-'));
		await writeFile(
			join(projectDir, MANIFEST_FILENAME),
			JSON.stringify({ project: { name: 'demo' }, templates: [] })
		);
		await seedSession(
			{ session: 'sess', user: { id: 'u', name: 'X', email: 'x@x.com' } },
			fakeHome
		);
		stubHome(fakeHome);
		vi.stubEnv('POLI_API_URL', API_URL);
		vi.stubEnv('POLI_PAGE_API_KEY', '');
		vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
		serveOrganizations([ACME, GLOBEX]);
		errors = [];
		vi.spyOn(console, 'error').mockImplementation((msg: unknown) => {
			errors.push(String(msg));
		});
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
			errors.push(String(chunk));
			return true;
		});
		savedExitCode = process.exitCode;
		process.exitCode = undefined;
		savedTTY = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
		process.stdin.isTTY = false as true;
		process.stdout.isTTY = false as true;
		confirmMock.mockReset();
		selectMock.mockReset();
	});

	afterEach(async () => {
		process.stdin.isTTY = savedTTY.stdin as true;
		process.stdout.isTTY = savedTTY.stdout as true;
		process.exitCode = savedExitCode;
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		await rm(projectDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
	});

	function poliLink(...args: string[]) {
		return createProgram().parseAsync(['link', ...args], { from: 'user' });
	}

	async function readCloud() {
		const manifest = JSON.parse(await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8'));
		return manifest.cloud;
	}

	it('links to the --org organization without a prompt', async () => {
		await poliLink('--org', 'globex');

		expect(selectMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
		expect(await readCloud()).toMatchObject({ orgSlug: 'globex', orgId: GLOBEX.id });
	});

	it('does not prompt with --org in a terminal either', async () => {
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;

		await poliLink('--org', 'acme');

		expect(selectMock).not.toHaveBeenCalled();
		expect((await readCloud()).orgSlug).toBe('acme');
	});

	it('refuses an unknown --org with exit 2, listing the organizations, and writes nothing', async () => {
		await poliLink('--org', 'initech');

		expect(selectMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(2);
		expect(errors.join('')).toContain(
			'Organization "initech" not found. Available: acme, globex'
		);
		expect(await readCloud()).toBeUndefined();
	});

	it('refuses an empty --org with exit 2 instead of picking the only organization', async () => {
		serveOrganizations([GLOBEX]);

		await poliLink('--org', '');

		expect(process.exitCode).toBe(2);
		expect(errors.join('')).toContain('Organization "" not found. Available: globex');
		expect(await readCloud()).toBeUndefined();
	});

	it('uses the only organization without a prompt', async () => {
		serveOrganizations([GLOBEX]);

		await poliLink();

		expect(selectMock).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
		expect((await readCloud()).orgSlug).toBe('globex');
	});

	it.each([
		['stdin', () => (process.stdout.isTTY = true)],
		['stdout', () => (process.stdin.isTTY = true)],
	])(
		'refuses with exit 2, listing the slugs, with several organizations when %s is not a TTY',
		async (_, otherIsTTY) => {
			otherIsTTY();

			await poliLink();

			expect(selectMock).not.toHaveBeenCalled();
			expect(process.exitCode).toBe(2);
			expect(errors.join('')).toContain(
				'You belong to several organizations (acme, globex). Pass `--org <slug>` to choose one.'
			);
			expect(await readCloud()).toBeUndefined();
		}
	);

	it('names server slugs on one line when it refuses', async () => {
		serveOrganizations([ACME, { ...GLOBEX, slug: 'glo\nbex\u001b[2J' }]);

		await poliLink();

		const written = errors.join('');
		expect(written).toContain('(acme, glo bex [2J)');
		expect(written).not.toMatch(/glo\nbex|\u001b\[2J/);
	});

	it('asks in a terminal with several organizations', async () => {
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;
		selectMock.mockResolvedValue('globex');

		await poliLink();

		expect(selectMock).toHaveBeenCalledTimes(1);
		expect(selectMock.mock.calls[0][0].choices.map((c: { value: string }) => c.value)).toEqual([
			'acme',
			'globex',
		]);
		expect(process.exitCode).toBeUndefined();
		expect((await readCloud()).orgSlug).toBe('globex');
	});

	describe('--access and --team', () => {
		it.each([
			[['--access', 'private'], '`--access` must be `open` or `restricted`.'],
			[
				['--access', 'open', '--team', 'design'],
				'`--team` needs `--access restricted`, or no `--access`.',
			],
		])('refuses %j with exit 2 before any request', async (args, message) => {
			const fetchMock = vi.fn();
			vi.stubGlobal('fetch', fetchMock);

			await poliLink('--org', 'acme', ...args);

			expect(process.exitCode).toBe(2);
			expect(errors.join('')).toContain(message);
			expect(fetchMock).not.toHaveBeenCalled();
			expect(await readCloud()).toBeUndefined();
		});

		it('prints the access line when the created project is restricted', async () => {
			const logs: string[] = [];
			vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
				logs.push(String(msg));
			});
			let body: Record<string, unknown> | undefined;
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string, init?: RequestInit) => {
					const draft = draftAnswer(url, init);
					if (draft) return draft;
					if (url === `${API_URL}/api/organizations`) return jsonResponse([ACME]);
					if (url === `${API_URL}/api/organizations/${ACME.id}/projects`) {
						if (init?.method === 'POST') {
							body = JSON.parse(init.body as string);
							return jsonResponse({
								id: '8274f64d-4ea2-4f96-b596-5727a7b17268',
								access: 'restricted',
							});
						}
						return jsonResponse([]);
					}
					return new Response('unexpected', { status: 500 });
				})
			);

			await poliLink('--org', 'acme', '--access', 'restricted');

			expect(process.exitCode).toBeUndefined();
			expect(body).toMatchObject({ access: 'restricted' });
			expect(logs).toContain(
				"Access: restricted. Only the organization's owners and admins, and the members and teams granted access, can see it."
			);
		});

		it('prints no access line for an open project', async () => {
			const logs: string[] = [];
			vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
				logs.push(String(msg));
			});

			await poliLink('--org', 'acme');

			expect(process.exitCode).toBeUndefined();
			expect(logs.join('\n')).not.toContain('Access:');
		});
	});
});
