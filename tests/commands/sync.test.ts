import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeSync, runSync } from '../../src/commands/sync.js';
import { createProgram } from '../../src/program.js';
import { seedSession } from '../helpers/session.js';
import { recordLink } from '../../src/cloud-link.js';
import { readPending } from '../../src/draft-bases.js';
import { MANIFEST_FILENAME } from '../../src/constants.js';
import { errorToExitCode } from '../../src/exit-codes.js';
import type { ApiClient } from '../../src/api-client.js';
import { createFakeApiClient } from '../helpers/fake-api-client.js';
import { createFakeDraft, mirrorFolder, type FakeDraft } from '../helpers/fake-draft.js';

const ORG_ID = '0e89d99e-1516-4b48-baa1-f49e660ad1c1';
const PROJECT_ID = '8274f64d-4ea2-4f96-b596-5727a7b17268';
const INVOICE = 'templates/invoice/invoice.html';

describe('poli sync', () => {
	let dir: string;
	let home: string;
	let draft: FakeDraft;
	let calls: string[];
	let client: ApiClient;
	let savedExitCode: typeof process.exitCode;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'poli-sync-cmd-'));
		home = await mkdtemp(join(tmpdir(), 'poli-sync-home-'));
		savedExitCode = process.exitCode;
		process.exitCode = undefined;
		await writeFile(
			join(dir, MANIFEST_FILENAME),
			JSON.stringify({
				project: { name: 'demo' },
				cloud: { orgSlug: 'acme', orgId: ORG_ID, projectSlug: 'demo', projectId: PROJECT_ID },
				templates: [],
			})
		);
		await mkdir(join(dir, 'templates', 'invoice'), { recursive: true });
		await writeFile(join(dir, INVOICE), '<h1>v1</h1>');
		await writeFile(join(dir, 'tailwind.css'), 'body{}');
		await seedSession(
			{ session: 'sess-tok', user: { id: 'u', name: 'X', email: 'x@x.com' } },
			home
		);
		await recordLink(dir, PROJECT_ID, home);

		draft = createFakeDraft();
		await mirrorFolder(draft, dir);
		vi.stubGlobal('fetch', draft.fetch);
		calls = [];
		client = createFakeApiClient({
			getOrganizations: async () => {
				calls.push('getOrganizations');
				return [{ id: ORG_ID, name: 'Acme', slug: 'acme' }];
			},
			listProjects: async () => {
				calls.push('listProjects');
				return [{ id: PROJECT_ID, name: 'Demo', slug: 'demo' }];
			},
			listDraftFiles: async (...args) => {
				calls.push('list');
				return draft.api.listDraftFiles(...args);
			},
			patchFiles: async (...args) => {
				calls.push('patch');
				return draft.api.patchFiles(...args);
			},
		});
	});

	afterEach(async () => {
		process.exitCode = savedExitCode;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		await rm(dir, { recursive: true, force: true });
		await rm(home, { recursive: true, force: true });
	});

	function sync(keepMine: string[] = [], takeTheirs: string[] = []) {
		return executeSync({ cwd: dir, keepMine, takeTheirs, apiClient: client, homeDir: home });
	}

	/** A first sync records the bases; then both sides change `paths`. */
	async function conflictOn(...paths: string[]): Promise<void> {
		await sync();
		for (const path of paths) {
			await writeFile(join(dir, path), `mine ${path}`);
			draft.files.set(path, Buffer.from(`theirs ${path}`));
		}
	}

	function captureOutput() {
		const out: string[] = [];
		const err: string[] = [];
		vi.spyOn(console, 'log').mockImplementation((msg: unknown = '') => {
			out.push(String(msg));
		});
		vi.spyOn(console, 'error').mockImplementation((msg: unknown = '') => {
			err.push(String(msg));
		});
		return { out, err };
	}

	it('sync syncs and exits 0 with no conflict', async () => {
		await mkdir(join(dir, 'partials'), { recursive: true });
		await writeFile(join(dir, 'partials', 'footer.html'), '<footer/>');
		const { out } = captureOutput();

		await runSync({ json: true }, { cwd: dir, apiClient: client, homeDir: home });

		expect(process.exitCode ?? 0).toBe(0);
		expect(JSON.parse(out.join('\n'))).toEqual({ synced: 1, conflicts: [], skipped: [] });
		expect(draft.files.get('partials/footer.html')?.toString()).toBe('<footer/>');
		// Reconciled first: the files the draft already had were not sent again.
		expect(draft.bodies).toHaveLength(1);
		expect(draft.bodies[0].added.map((e) => e.path)).toEqual(['partials/footer.html']);
	});

	it('syncs the rest but exits 2 when a template names a file left out', async () => {
		await sync();
		await writeFile(join(dir, '.gitignore'), 'assets/images/private/\n');
		await mkdir(join(dir, 'assets', 'images', 'private'), { recursive: true });
		await writeFile(join(dir, 'assets', 'images', 'private', 'logo.png'), 'png');
		await writeFile(join(dir, INVOICE), '<img poli-asset="images/private/logo.png">');
		const { out, err } = captureOutput();

		await runSync({ json: true }, { cwd: dir, apiClient: client, homeDir: home });

		expect(process.exitCode).toBe(2);
		// The invoice and .gitignore: a file left out by .gitignore is the user's choice, not a skip.
		expect(JSON.parse(out.join('\n'))).toEqual({ synced: 2, conflicts: [], skipped: [] });
		expect(draft.files.get(INVOICE)?.toString()).toContain('poli-asset');
		expect(draft.files.has('assets/images/private/logo.png')).toBe(false);
		expect(err.join('\n')).toContain(`assets/images/private/logo.png (named in ${INVOICE})`);
	});

	it('sync applies --keep-mine and --take-theirs', async () => {
		await conflictOn(INVOICE, 'tailwind.css');

		const result = await sync([INVOICE], ['tailwind.css']);

		expect(result.conflicts).toEqual([]);
		expect(result.synced).toBe(1);
		expect(draft.files.get(INVOICE)?.toString()).toBe(`mine ${INVOICE}`);
		expect(await readFile(join(dir, 'tailwind.css'), 'utf-8')).toBe('theirs tailwind.css');
		expect(draft.files.get('tailwind.css')?.toString()).toBe('theirs tailwind.css');
		expect(await readPending(dir, PROJECT_ID, home)).toEqual([]);
	});

	it('refuses a flag path that is not in conflict', async () => {
		await conflictOn(INVOICE);
		// Reported once, so the conflict is stored as pending.
		expect((await sync()).conflicts.map((c) => c.path)).toEqual([INVOICE]);
		const pendingBefore = await readPending(dir, PROJECT_ID, home);
		const bodiesBefore = draft.bodies.length;

		const err = await sync(['templates/invoice/invoce.html']).catch((e: unknown) => e);

		expect(errorToExitCode(err)).toBe(2);
		expect((err as Error).message).toContain('templates/invoice/invoce.html');
		expect((err as Error).message).toContain(INVOICE);
		// Nothing written: not the local file, not the draft, not the store.
		expect(await readFile(join(dir, INVOICE), 'utf-8')).toBe(`mine ${INVOICE}`);
		expect(draft.files.get(INVOICE)?.toString()).toBe(`theirs ${INVOICE}`);
		expect(draft.bodies).toHaveLength(bodiesBefore);
		expect(await readPending(dir, PROJECT_ID, home)).toEqual(pendingBefore);
	});

	it('refuses a typo before any request', async () => {
		await conflictOn(INVOICE);
		await sync();
		calls.length = 0;

		const err = await sync(['templates/invoice/invoce.html']).catch((e: unknown) => e);

		expect(errorToExitCode(err)).toBe(2);
		expect((err as Error).message).toContain('templates/invoice/invoce.html');
		expect(calls).toEqual([]);
	});

	it('refuses, with no flag applied, a changed path the sync finds not in conflict', async () => {
		await conflictOn(INVOICE);
		await writeFile(join(dir, 'tailwind.css'), 'body{color:red}');

		const err = await sync([], ['tailwind.css']).catch((e: unknown) => e);

		expect(errorToExitCode(err)).toBe(2);
		expect((err as Error).message).toMatch(/Not in conflict: "tailwind\.css"\. The files in conflict are "templates\/invoice\/invoice\.html"/);
		// Synced as a plain change, not taken from the draft.
		expect(await readFile(join(dir, 'tailwind.css'), 'utf-8')).toBe('body{color:red}');
		expect(draft.files.get('tailwind.css')?.toString()).toBe('body{color:red}');
		expect(await readFile(join(dir, INVOICE), 'utf-8')).toBe(`mine ${INVOICE}`);
	});

	it('a new conflict does not hold back the other changes', async () => {
		await conflictOn(INVOICE);
		await mkdir(join(dir, 'partials'), { recursive: true });
		await writeFile(join(dir, 'partials', 'footer.html'), '<footer/>');
		const { out } = captureOutput();

		await runSync({ json: true }, { cwd: dir, apiClient: client, homeDir: home });

		expect(process.exitCode).toBe(7);
		const result = JSON.parse(out.join('\n'));
		expect(result.synced).toBe(1);
		expect(result.conflicts.map((c: { path: string }) => c.path)).toEqual([INVOICE]);
		expect(draft.files.get('partials/footer.html')?.toString()).toBe('<footer/>');
		expect(draft.files.get(INVOICE)?.toString()).toBe(`theirs ${INVOICE}`);
	});

	it('--take-theirs on a file the cloud changed again stays in conflict', async () => {
		await conflictOn(INVOICE);
		// The draft's file changes on every listing: whichever listing reported
		// the conflict, the one --take-theirs checks before writing sees another.
		let version = 0;
		const listDraftFiles = client.listDraftFiles;
		client = createFakeApiClient({
			getOrganizations: client.getOrganizations,
			listProjects: client.listProjects,
			patchFiles: client.patchFiles,
			listDraftFiles: async (...args) => {
				draft.files.set(INVOICE, Buffer.from(`theirs ${INVOICE} v${++version}`));
				return listDraftFiles(...args);
			},
		});
		const { err } = captureOutput();

		const program = createProgram();
		const cmd = program.commands.find((c) => c.name() === 'sync')!;
		cmd.action((opts) => runSync(opts, { cwd: dir, apiClient: client, homeDir: home }));
		await program.parseAsync(['sync', '--take-theirs', '--', INVOICE, '--json'], {
			from: 'user',
		});

		expect(process.exitCode).toBe(7);
		expect(err.join('\n')).toContain(`poli sync --take-theirs -- ${INVOICE}`);
		expect(await readFile(join(dir, INVOICE), 'utf-8')).toBe(`mine ${INVOICE}`);
		expect((await readPending(dir, PROJECT_ID, home))?.map((p) => p.path)).toEqual([INVOICE]);
	});

	it('a path in both flags exits 2', async () => {
		await conflictOn(INVOICE);
		calls.length = 0;

		const err = await sync([INVOICE], [INVOICE]).catch((e: unknown) => e);

		expect(errorToExitCode(err)).toBe(2);
		expect((err as Error).message).toMatch(/both --keep-mine and --take-theirs/);
		// Refused before any request.
		expect(calls).toEqual([]);
		expect(await readFile(join(dir, INVOICE), 'utf-8')).toBe(`mine ${INVOICE}`);
	});

	it('prints the flags and exits 7 for conflicts left', async () => {
		await conflictOn(INVOICE);
		const { out, err } = captureOutput();

		await runSync({ json: true }, { cwd: dir, apiClient: client, homeDir: home });

		expect(process.exitCode).toBe(7);
		const result = JSON.parse(out.join('\n'));
		expect(result.synced).toBe(0);
		expect(result.conflicts.map((c: { path: string }) => c.path)).toEqual([INVOICE]);
		const message = err.join('\n');
		expect(message).toContain(`poli sync --keep-mine -- ${INVOICE}`);
		expect(message).toContain(`poli sync --take-theirs -- ${INVOICE}`);
	});

	it.each([
		['--keep-mine', `mine ${INVOICE}`],
		['--take-theirs', `theirs ${INVOICE}`],
	])('the printed `poli sync %s -- <paths>` works verbatim', async (flag, expected) => {
		await conflictOn(INVOICE, 'tailwind.css');
		const { err } = captureOutput();
		await runSync({ json: true }, { cwd: dir, apiClient: client, homeDir: home });
		expect(process.exitCode).toBe(7);
		const printed = err
			.join('\n')
			.split('\n')
			.map((line) => line.trim())
			.find((line) => line.startsWith(`poli sync ${flag} -- `));
		expect(printed).toBe(`poli sync ${flag} -- tailwind.css ${INVOICE}`);

		process.exitCode = undefined;
		const program = createProgram();
		const cmd = program.commands.find((c) => c.name() === 'sync')!;
		cmd.action((opts) => runSync(opts, { cwd: dir, apiClient: client, homeDir: home }));
		await program.parseAsync(printed!.split(' ').slice(1), { from: 'user' });

		expect(process.exitCode ?? 0).toBe(0);
		expect(draft.files.get(INVOICE)?.toString()).toBe(expected);
		expect(await readFile(join(dir, INVOICE), 'utf-8')).toBe(expected);
		expect(await readPending(dir, PROJECT_ID, home)).toEqual([]);
	});

	it('marks a file only the draft has: keep-mine deletes it from the draft', async () => {
		draft.files.set('partials/footer.html', Buffer.from('<footer/>'));
		const { out, err } = captureOutput();

		await runSync({ json: true }, { cwd: dir, apiClient: client, homeDir: home });

		expect(process.exitCode).toBe(7);
		// The JSON keeps its documented shape.
		expect(JSON.parse(out.join('\n')).conflicts).toEqual([
			{ path: 'partials/footer.html', remoteSha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
		]);
		const message = err.join('\n').split('\n');
		expect(message[0]).toBe('1 file(s) differ from the cloud draft:');
		expect(message[1]).toBe(
			'  partials/footer.html (not in this folder: keep-mine deletes it from the draft)'
		);
	});

	describe('when the API cannot be reached', () => {
		/** Real `setImmediate`: only `setTimeout` is faked, so file I/O still runs. */
		async function until(condition: () => boolean): Promise<void> {
			while (!condition()) await new Promise((resolve) => setImmediate(resolve));
		}

		let patches: number;

		beforeEach(async () => {
			await sync();
			await writeFile(join(dir, INVOICE), '<h1>v2</h1>');
			patches = 0;
			client = createFakeApiClient({
				getOrganizations: client.getOrganizations,
				listProjects: client.listProjects,
				listDraftFiles: client.listDraftFiles,
				patchFiles: async () => {
					patches++;
					throw new TypeError('fetch failed');
				},
			});
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('gives up after 5 attempts (15 s of backoff) and exits 3', async () => {
			const { err } = captureOutput();
			const run = runSync({ json: true }, { cwd: dir, apiClient: client, homeDir: home });

			for (const [delay, attempt] of [
				[1000, 1],
				[2000, 2],
				[4000, 3],
				[8000, 4],
			] as const) {
				await until(() => patches === attempt);
				await vi.advanceTimersByTimeAsync(delay);
			}
			await run;

			expect(patches).toBe(5);
			expect(process.exitCode).toBe(3);
			expect(err.join('\n')).toMatch(/could not reach the Poli Page API after 5 attempts/i);
		});

		it('an abort during the backoff stops at once, sending nothing more', async () => {
			const controller = new AbortController();
			const run = executeSync({
				cwd: dir,
				keepMine: [],
				takeTheirs: [],
				apiClient: client,
				homeDir: home,
				signal: controller.signal,
			}).catch((e: unknown) => e);
			await until(() => patches === 1);

			controller.abort();

			expect(((await run) as Error).message).toMatch(/abort/i);
			expect(patches).toBe(1);
		});
	});
});
