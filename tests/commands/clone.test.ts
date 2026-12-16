import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeClone } from '../../src/commands/clone.js';
import { createProgram } from '../../src/program.js';
import { seedSession } from '../helpers/session.js';
import { isLinkConfirmed } from '../../src/cloud-link.js';
import { readBases } from '../../src/draft-bases.js';
import { readSyncableFiles } from '../../src/project-sync.js';
import { errorToExitCode } from '../../src/exit-codes.js';
import type { ApiClient, DraftFile } from '../../src/api-client.js';
import { createFakeApiClient } from '../helpers/fake-api-client.js';
import { stubHome } from '../helpers/fake-home.js';

const ORG = { id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' };
const PROJECT = { id: '6f1c2b8e-3d4a-4f5b-9c6d-7e8f9a0b1c2d', name: 'Invoices', slug: 'invoices' };

const SERVER_MANIFEST = JSON.stringify(
	{
		project: { name: 'Invoices' },
		templates: [{ name: 'invoice', template: 'invoice.html', mock: 'invoice.json' }],
		fonts: [],
		// A server-supplied cloud block is never trusted: the CLI writes its own.
		cloud: { orgSlug: 'someone-else', projectId: '11111111-1111-4111-8111-111111111111' },
	},
	null,
	2
);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

function sha(bytes: Buffer | string): string {
	return createHash('sha256').update(bytes).digest('hex');
}

type Draft = Record<string, Buffer>;

function baseDraft(): Draft {
	return {
		'poli-page.json': Buffer.from(SERVER_MANIFEST),
		'tailwind.css': Buffer.from("@import 'tailwindcss';\n"),
		'templates/invoice/invoice.html': Buffer.from('<h1>{{ title }}</h1>'),
		'templates/invoice/invoice.json': Buffer.from('{"title":"Hi"}'),
		'assets/images/logo.png': PNG,
	};
}

function listing(draft: Draft, generation = 1): DraftFile[] {
	return Object.entries(draft).map(([path, bytes], i) => ({
		path,
		size: bytes.length,
		sha256: sha(bytes),
		url: `https://files.example/g${generation}/${i}`,
		expiresAt: '2099-01-01T00:00:00.000Z',
	}));
}

/** Serves every listed URL with its draft's bytes, or with `served` when given. */
function storage(files: DraftFile[], draft: Draft, served: Partial<Record<string, Buffer>> = {}) {
	const byUrl = new Map(files.map((f) => [f.url, served[f.path] ?? draft[f.path]!]));
	return vi.fn(async (url: string | URL | Request) => {
		const bytes = byUrl.get(String(url));
		if (!bytes) return new Response('expired', { status: 403 });
		return new Response(new Uint8Array(bytes), { status: 200 });
	});
}

function makeClient(
	files: () => DraftFile[],
	options: { role?: string; calls?: string[] } = {}
): ApiClient {
	const calls = options.calls ?? [];
	return createFakeApiClient({
		getOrganizations: async () => [ORG],
		listProjects: async () => [{ ...PROJECT, role: options.role ?? 'developer' }],
		listDraftFiles: async (_session, orgId, projectId) => {
			calls.push(`listDraftFiles ${orgId} ${projectId}`);
			return files();
		},
	});
}

async function failure(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (err) {
		return err as Error;
	}
	throw new Error('expected a failure');
}

describe('poli clone', () => {
	let cwd: string;
	let home: string;

	beforeEach(async () => {
		cwd = await realpath(await mkdtemp(join(tmpdir(), 'poli-clone-')));
		home = await mkdtemp(join(tmpdir(), 'poli-home-'));
		await seedSession(
			{ session: 'sess', user: { id: 'u', name: 'X', email: 'x@x.com' } },
			home
		);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		await rm(cwd, { recursive: true, force: true });
		await rm(home, { recursive: true, force: true });
	});

	async function clone(
		draft: Draft,
		options: {
			dir?: string;
			target?: string;
			role?: string;
			served?: Partial<Record<string, Buffer>>;
			files?: DraftFile[];
		} = {}
	) {
		const files = options.files ?? listing(draft);
		return executeClone({
			target: options.target ?? 'acme/invoices',
			dir: options.dir,
			cwd,
			homeDir: home,
			apiClient: makeClient(() => files, { role: options.role }),
			fetchFn: storage(files, draft, options.served) as unknown as typeof fetch,
		});
	}

	it('clones into ./<slug>, linked, with bases', async () => {
		const draft = baseDraft();
		const result = await clone(draft);

		const dir = join(cwd, 'invoices');
		expect(result).toEqual({ dir, orgSlug: 'acme', projectSlug: 'invoices', files: 5 });
		expect(await readFile(join(dir, 'templates/invoice/invoice.html'), 'utf-8')).toBe(
			'<h1>{{ title }}</h1>'
		);
		expect((await readFile(join(dir, 'assets/images/logo.png'))).equals(PNG)).toBe(true);
		expect(await readFile(join(dir, 'tailwind.css'), 'utf-8')).toBe("@import 'tailwindcss';\n");

		const manifestText = await readFile(join(dir, 'poli-page.json'), 'utf-8');
		const manifest = JSON.parse(manifestText);
		expect(manifest.cloud).toEqual({
			orgSlug: 'acme',
			orgId: ORG.id,
			projectSlug: 'invoices',
			projectId: PROJECT.id,
		});
		expect(manifest.project).toEqual({ name: 'Invoices' });
		// The server's manifest, its cloud block replaced, written as the CLI writes manifests.
		expect(manifest).toEqual({ ...JSON.parse(SERVER_MANIFEST), cloud: manifest.cloud });
		expect(manifestText.startsWith('{\n\t"project": {')).toBe(true);
		expect(manifestText.endsWith('}\n')).toBe(true);

		expect(await isLinkConfirmed(dir, PROJECT.id, home)).toBe(true);
		const bases = await readBases(dir, PROJECT.id, home);
		expect(Object.keys(bases!).sort()).toEqual(Object.keys(draft).sort());
		expect(bases!['templates/invoice/invoice.html']).toEqual({
			server: sha(draft['templates/invoice/invoice.html']!),
			local: sha(draft['templates/invoice/invoice.html']!),
		});
		expect(bases!['assets/images/logo.png']).toEqual({ server: sha(PNG), local: sha(PNG) });
		expect(bases!['poli-page.json']).toEqual({
			server: sha(draft['poli-page.json']!),
			local: sha(manifestText),
		});
	});

	it('records the hash the sync will see for a text file that is not valid UTF-8', async () => {
		const draft = baseDraft();
		draft['tailwind.css'] = Buffer.from([0x62, 0x6f, 0x64, 0x79, 0xff, 0x7b, 0x7d]);
		await clone(draft);

		const dir = join(cwd, 'invoices');
		const bases = await readBases(dir, PROJECT.id, home);
		const local = await readSyncableFiles(dir);
		expect(bases!['tailwind.css']!.server).toBe(sha(draft['tailwind.css']!));
		// Same as the sync's, so the first `poli dev` sends nothing.
		for (const path of Object.keys(draft)) {
			expect(bases![path]!.local, path).toBe(local.hashes.get(path));
		}
	});

	it('clones into the given dir', async () => {
		const result = await clone(baseDraft(), { dir: 'work/copy' });

		const dir = join(cwd, 'work', 'copy');
		expect(result.dir).toBe(dir);
		expect(
			JSON.parse(await readFile(join(dir, 'poli-page.json'), 'utf-8')).cloud.projectId
		).toBe(PROJECT.id);
		await expect(lstat(join(cwd, 'invoices'))).rejects.toThrow();
	});

	it('accepts a dir holding only dot files', async () => {
		const dir = join(cwd, 'invoices');
		await mkdir(join(dir, '.git'), { recursive: true });
		await writeFile(join(dir, '.gitignore'), 'output/\n');

		await clone(baseDraft());

		expect(await readFile(join(dir, '.gitignore'), 'utf-8')).toBe('output/\n');
		expect(await readFile(join(dir, 'tailwind.css'), 'utf-8')).toContain('tailwindcss');
	});

	it("writes the project's text files, dot files included", async () => {
		await clone({
			...baseDraft(),
			'.gitignore': Buffer.from('output/\n'),
			'docs/Release notes.md': Buffer.from('# Notes\n'),
		});

		const dir = join(cwd, 'invoices');
		expect(await readFile(join(dir, '.gitignore'), 'utf-8')).toBe('output/\n');
		expect(await readFile(join(dir, 'docs', 'Release notes.md'), 'utf-8')).toBe('# Notes\n');
	});

	it('refuses to replace a dot file the draft has too, and keeps it', async () => {
		const dir = join(cwd, 'invoices');
		await mkdir(dir);
		await writeFile(join(dir, '.gitignore'), 'mine\n');

		const err = await failure(clone({ ...baseDraft(), '.gitignore': Buffer.from('theirs\n') }));

		expect(err.message).toContain('already has .gitignore');
		expect(await readdir(dir)).toEqual(['.gitignore']);
		expect(await readFile(join(dir, '.gitignore'), 'utf-8')).toBe('mine\n');
	});

	it('refuses a non-empty dir and changes nothing', async () => {
		const dir = join(cwd, 'invoices');
		await mkdir(dir);
		await writeFile(join(dir, 'notes.md'), 'mine');
		const calls: string[] = [];
		const files = listing(baseDraft());

		const err = await failure(
			executeClone({
				target: 'acme/invoices',
				cwd,
				homeDir: home,
				apiClient: makeClient(() => files, { calls }),
				fetchFn: storage(files, baseDraft()) as unknown as typeof fetch,
			})
		);

		expect(errorToExitCode(err)).toBe(2);
		expect(err.message).toContain('not empty');
		expect(await readdir(dir)).toEqual(['notes.md']);
		expect(calls).toEqual([]);
	});

	describe('inside a project', () => {
		/** A Poli Page project in `dir`, linked to `cloud` when given. */
		async function project(dir: string, cloud?: { orgSlug: string; projectSlug: string }) {
			await mkdir(dir, { recursive: true });
			const manifest = {
				name: 'Other',
				templates: [],
				...(cloud && {
					cloud: { ...cloud, orgId: 'org-1', projectId: 'proj-other' },
				}),
			};
			await writeFile(join(dir, 'poli-page.json'), JSON.stringify(manifest));
		}

		async function refusal(dir?: string): Promise<{ err: Error; calls: string[] }> {
			const calls: string[] = [];
			const files = listing(baseDraft());
			const err = await failure(
				executeClone({
					target: 'acme/invoices',
					dir,
					cwd,
					homeDir: home,
					apiClient: makeClient(() => files, { calls }),
					fetchFn: storage(files, baseDraft()) as unknown as typeof fetch,
				})
			);
			return { err, calls };
		}

		it('refuses to clone into the folder of another project', async () => {
			await project(cwd);

			const { err, calls } = await refusal();

			expect(errorToExitCode(err)).toBe(2);
			expect(err.message).toContain(`inside the Poli Page project at ${cwd}`);
			expect((await readdir(cwd)).sort()).toEqual(['poli-page.json']);
			expect(calls).toEqual([]);
		});

		it('refuses a folder nested deep in another project', async () => {
			await project(cwd);
			await mkdir(join(cwd, 'a', 'b'), { recursive: true });

			const { err } = await refusal(join('a', 'b', 'invoices'));

			expect(err.message).toContain(`inside the Poli Page project at ${cwd}`);
			expect(await readdir(join(cwd, 'a', 'b'))).toEqual([]);
		});

		it('refuses a folder reached through a symlink into a project', async () => {
			const real = join(cwd, 'real');
			await project(real);
			await mkdir(join(real, 'sub'));
			await symlink(join(real, 'sub'), join(cwd, 'alias'), 'dir');

			const { err } = await refusal(join('alias', 'invoices'));

			expect(err.message).toContain(`inside the Poli Page project at ${real}`);
		});

		it('says the project is already there when the enclosing project is this one', async () => {
			await project(cwd, { orgSlug: 'acme', projectSlug: 'invoices' });

			const { err, calls } = await refusal();

			expect(errorToExitCode(err)).toBe(2);
			expect(err.message).toContain(`${cwd} is already a clone of acme/invoices`);
			expect(err.message).toContain('poli sync');
			expect(calls).toEqual([]);
		});

		it('says the project is already there when the target folder is this one', async () => {
			await project(join(cwd, 'invoices'), { orgSlug: 'acme', projectSlug: 'invoices' });

			const { err } = await refusal();

			expect(err.message).toContain(
				`${join(cwd, 'invoices')} is already a clone of acme/invoices`
			);
		});

		it('counts an unreadable manifest as another project', async () => {
			await writeFile(join(cwd, 'poli-page.json'), '{ not json');

			const { err } = await refusal();

			expect(err.message).toContain(`inside the Poli Page project at ${cwd}`);
		});
	});

	it('refuses a malformed target', async () => {
		for (const target of [
			'invoices',
			'acme/',
			'/invoices',
			'acme/invoices/x',
			'acme/../x',
			'Acme Corp/x',
		]) {
			const err = await failure(clone(baseDraft(), { target }));
			expect(errorToExitCode(err), target).toBe(2);
		}
		expect(await readdir(cwd)).toEqual([]);
	});

	it('refuses an unknown project as not found or not visible', async () => {
		const err = await failure(clone(baseDraft(), { target: 'acme/other' }));
		expect(errorToExitCode(err)).toBe(2);
		expect(err.message).toContain('not found or not visible to you');
		expect(await readdir(cwd)).toEqual([]);
	});

	it('refuses a viewer project', async () => {
		const err = await failure(clone(baseDraft(), { role: 'viewer' }));
		expect(errorToExitCode(err)).toBe(5);
		expect(await readdir(cwd)).toEqual([]);
	});

	it.each([
		'../x.html',
		'/abs.html',
		'templates\\a\\a.html',
		'templates/./a/a.html',
		'notes/x.txt',
	])('refuses a hostile path and leaves nothing (%s)', async (hostile) => {
		const draft = { ...baseDraft(), [hostile]: Buffer.from('<p>x</p>') };
		const err = await failure(clone(draft));

		expect(errorToExitCode(err)).not.toBe(0);
		expect(err.message).toContain(JSON.stringify(hostile));
		expect(await readdir(cwd)).toEqual([]);
		await expect(lstat(join(cwd, '..', 'x.html'))).rejects.toThrow();
	});

	it.each([
		['a non-portable name', { 'partials/con.html': Buffer.from('x') }],
		['a segment ending in a dot', { 'templates/invoice/a./b.html': Buffer.from('x') }],
		[
			'two paths equal once case-folded',
			{ 'partials/Header.html': Buffer.from('x'), 'partials/header.html': Buffer.from('y') },
		],
		[
			'a file that is another path folder',
			{ 'partials/a.html': Buffer.from('x'), 'partials/a.html/b.html': Buffer.from('y') },
		],
	])('refuses a listing with %s and leaves nothing', async (_what, extra) => {
		const err = await failure(clone({ ...baseDraft(), ...extra }));
		expect(errorToExitCode(err)).not.toBe(0);
		expect(await readdir(cwd)).toEqual([]);
	});

	it('refuses a listing with the same path twice', async () => {
		const files = listing(baseDraft());
		const err = await failure(clone(baseDraft(), { files: [...files, files[1]!] }));
		expect(errorToExitCode(err)).not.toBe(0);
		expect(await readdir(cwd)).toEqual([]);
	});

	it('refuses a listing over 1000 files', async () => {
		const many = listing(baseDraft());
		for (let i = many.length; i <= 1000; i++) {
			many.push({ ...many[2]!, path: `partials/p${i}.html` });
		}
		expect(errorToExitCode(await failure(clone(baseDraft(), { files: many })))).toBe(3);
		expect(await readdir(cwd)).toEqual([]);
	});

	it('clones a draft past the old 20 MiB ceiling', async () => {
		const draft = baseDraft();
		const fonts = [1, 2, 3].map((i) => Buffer.alloc(9 * 1024 * 1024, i));
		fonts.forEach((bytes, i) => (draft[`assets/fonts/f${i}.woff2`] = bytes));
		draft['docs/notes.md'] = Buffer.from('# notes');

		const result = await clone(draft);

		expect(result.files).toBe(Object.keys(draft).length);
		for (const [i, bytes] of fonts.entries()) {
			// `equals`: a deep comparison of 9 MiB would take seconds.
			expect(
				(await readFile(join(cwd, 'invoices', 'assets', 'fonts', `f${i}.woff2`))).equals(
					bytes
				)
			).toBe(true);
		}
		expect(await readFile(join(cwd, 'invoices', 'docs', 'notes.md'), 'utf-8')).toBe('# notes');
		// No temporary file is left beside them.
		expect((await readdir(join(cwd, 'invoices', 'assets', 'fonts'))).sort()).toEqual([
			'f0.woff2',
			'f1.woff2',
			'f2.woff2',
		]);
	});

	it('refuses a draft without poli-page.json and writes nothing', async () => {
		const draft = baseDraft();
		delete draft['poli-page.json'];
		const err = await failure(clone(draft));
		expect(errorToExitCode(err)).toBe(2);
		expect(err.message).toContain('poli-page.json');
		expect(await readdir(cwd)).toEqual([]);
	});

	it('does not write through a symlink', async () => {
		const outside = await mkdtemp(join(tmpdir(), 'poli-clone-outside-'));
		try {
			await symlink(outside, join(cwd, 'invoices'), 'dir');
			const err = await failure(clone(baseDraft()));

			expect(errorToExitCode(err)).toBe(2);
			expect(await readdir(outside)).toEqual([]);
			expect((await lstat(join(cwd, 'invoices'))).isSymbolicLink()).toBe(true);
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it('fails on a hash mismatch and removes the folder', async () => {
		const err = await failure(
			clone(baseDraft(), {
				served: { 'templates/invoice/invoice.json': Buffer.from('{"title":"Ho"}') },
			})
		);

		expect(errorToExitCode(err)).toBe(3);
		expect(err.message).toContain('templates/invoice/invoice.json');
		expect(err.message).not.toContain('files.example');
		expect(await readdir(cwd)).toEqual([]);
		await expect(lstat(join(home, '.polipage', 'draft-bases.json'))).rejects.toThrow();
	});

	it('removes only what it wrote from a dir holding dot files', async () => {
		const dir = join(cwd, 'invoices');
		await mkdir(join(dir, '.git'), { recursive: true });
		await writeFile(join(dir, '.git', 'HEAD'), 'ref');
		await writeFile(join(dir, '.gitignore'), 'output/\n');
		// The base store cannot be written: the clone fails after every file is on disk.
		await mkdir(join(home, '.polipage', 'draft-bases.json'), { recursive: true });

		const err = await failure(clone(baseDraft()));

		expect(err).toBeInstanceOf(Error);
		expect((await readdir(dir)).sort()).toEqual(['.git', '.gitignore']);
		expect(await readFile(join(dir, '.git', 'HEAD'), 'utf-8')).toBe('ref');
		expect(await isLinkConfirmed(dir, PROJECT.id, home)).toBe(false);
	});

	it('removes the folder it created when a late step fails', async () => {
		await mkdir(join(home, '.polipage', 'draft-bases.json'), { recursive: true });

		await failure(clone(baseDraft(), { dir: 'work/copy' }));

		expect(await readdir(cwd)).toEqual([]);
	});

	it('lists again once on 403', async () => {
		const draft = baseDraft();
		const first = listing(draft, 1);
		const second = listing(draft, 2);
		const calls: string[] = [];
		const answers = [first, second];
		// Only the second generation of URLs is served: every first URL is expired.
		const fetchFn = storage(second, draft);

		const result = await executeClone({
			target: 'acme/invoices',
			cwd,
			homeDir: home,
			apiClient: makeClient(() => answers.shift() ?? second, { calls }),
			fetchFn: fetchFn as unknown as typeof fetch,
		});

		expect(result.files).toBe(5);
		expect(calls).toHaveLength(2);
		expect(await readFile(join(cwd, 'invoices', 'tailwind.css'), 'utf-8')).toContain(
			'tailwindcss'
		);
	});

	it('fails and leaves nothing when the second URL is refused too', async () => {
		const draft = baseDraft();
		const first = listing(draft, 1);
		const second = listing(draft, 2);
		const answers = [first, second];
		const err = await failure(
			executeClone({
				target: 'acme/invoices',
				cwd,
				homeDir: home,
				apiClient: makeClient(() => answers.shift() ?? second),
				fetchFn: storage([], draft) as unknown as typeof fetch,
			})
		);
		expect(errorToExitCode(err)).toBe(3);
		expect(await readdir(cwd)).toEqual([]);
	});

	it('refuses an API key without a session', async () => {
		await rm(home, { recursive: true, force: true });
		home = await mkdtemp(join(tmpdir(), 'poli-home-'));
		vi.stubEnv('POLI_PAGE_API_KEY', 'pp_test_0123456789abcdef0123456789abcdef');

		const err = await failure(clone(baseDraft()));

		expect(errorToExitCode(err)).toBe(4);
		expect(err.message).toContain('Not logged in');
		expect(await readdir(cwd)).toEqual([]);
	});

	describe('command', () => {
		let savedExitCode: typeof process.exitCode;
		let out: string[];
		let errors: string[];

		beforeEach(() => {
			savedExitCode = process.exitCode;
			process.exitCode = undefined;
			out = [];
			errors = [];
			vi.spyOn(console, 'log').mockImplementation((msg: unknown = '') => {
				out.push(String(msg));
			});
			vi.spyOn(console, 'error').mockImplementation((msg: unknown) => {
				errors.push(String(msg));
			});
			stubHome(home);
		});

		afterEach(() => {
			process.exitCode = savedExitCode;
		});

		it('exits 2 on a malformed target', async () => {
			await createProgram().parseAsync(['clone', 'nope'], { from: 'user' });
			expect(process.exitCode).toBe(2);
			expect(errors.join('\n')).toContain('<org>/<project>');
		});
	});
});
