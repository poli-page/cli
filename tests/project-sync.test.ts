import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createProjectSyncer,
	isInIgnoredProjectDirectory,
	SyncConflictError,
	UnresolvedConflictsError,
	readAllProjectFiles,
	shouldIgnoreProjectPath,
} from '../src/project-sync.js';
import { ApiError, DraftConflictError } from '../src/api-client.js';
import { resolveConflicts } from '../src/draft-files.js';
import type { CloudContext } from '../src/cloud-context.js';
import { readBases, readPending, writeBases, type DraftBase } from '../src/draft-bases.js';
import { createFakeApiClient } from './helpers/fake-api-client.js';
import { createFakeDraft, type FakeDraft } from './helpers/fake-draft.js';

const ctx: CloudContext = {
	session: 'sess',
	orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
	orgSlug: 'acme',
	projectId: '8274f64d-4ea2-4f96-b596-5727a7b17268',
	projectSlug: 'demo',
};

function hex(content: string | Buffer): string {
	return createHash('sha256').update(Buffer.from(content)).digest('hex');
}

describe('shouldIgnoreProjectPath', () => {
	it('skips build output, VCS metadata and noise', () => {
		expect(shouldIgnoreProjectPath('node_modules/x/index.js')).toBe(true);
		expect(shouldIgnoreProjectPath('.git/HEAD')).toBe(true);
		expect(shouldIgnoreProjectPath('output/invoice/a4-portrait/invoice.pdf')).toBe(true);
		expect(shouldIgnoreProjectPath('dist/index.js')).toBe(true);
		expect(shouldIgnoreProjectPath('templates/.DS_Store')).toBe(true);
		expect(shouldIgnoreProjectPath('debug.log')).toBe(true);
	});

	it('keeps project sources', () => {
		expect(shouldIgnoreProjectPath('templates/invoice/invoice.html')).toBe(false);
		expect(shouldIgnoreProjectPath('tailwind.css')).toBe(false);
	});

	// On Windows `relative()` produces backslash-separated paths and the
	// caller hands them over raw. The ignore rules must hold under both
	// separator styles or `node_modules` ends up in the cloud draft.
	it('applies the same rules to backslash-separated (Windows) paths', () => {
		expect(shouldIgnoreProjectPath('node_modules\\pkg\\thing.json')).toBe(true);
		expect(shouldIgnoreProjectPath('.git\\objects\\ab\\cdef.json')).toBe(true);
		expect(shouldIgnoreProjectPath('output\\invoice\\a4-portrait\\output.html')).toBe(true);
		expect(shouldIgnoreProjectPath('dist\\index.json')).toBe(true);
		expect(shouldIgnoreProjectPath('templates\\.DS_Store')).toBe(true);
		expect(shouldIgnoreProjectPath('logs\\debug.log')).toBe(true);
	});

	it('keeps project sources given with backslash separators', () => {
		expect(shouldIgnoreProjectPath('templates\\invoice\\invoice.html')).toBe(false);
		expect(shouldIgnoreProjectPath('assets\\fonts\\dm-sans.woff2')).toBe(false);
	});
});

describe('createProjectSyncer', () => {
	let dir: string;
	let home: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'poli-sync-'));
		home = await mkdtemp(join(tmpdir(), 'poli-home-'));
		await mkdir(join(dir, 'templates', 'invoice'), { recursive: true });
		await writeFile(join(dir, 'templates', 'invoice', 'invoice.html'), '<h1>v1</h1>');
		await writeFile(join(dir, 'tailwind.css'), 'body{}');
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		await rm(dir, { recursive: true, force: true });
		await rm(home, { recursive: true, force: true });
	});

	/** A draft holding `initial`, and a syncer of `dir` against it. */
	function setup(
		initial: Record<string, string | Buffer> = {},
		onNonPortable?: (p: string) => void
	) {
		const draft = createFakeDraft(initial);
		vi.stubGlobal('fetch', draft.fetch);
		const client = createFakeApiClient(draft.api);
		const syncer = createProjectSyncer({ cwd: dir, client, ctx, homeDir: home, onNonPortable });
		return { draft, client, syncer };
	}

	/**
	 * Bases as a sync of the current files would leave them. The draft holds
	 * `server <path>` for each file it does not hold yet, so a file the test
	 * put in the draft differs from its base.
	 */
	async function baseEverything(draft: FakeDraft): Promise<Record<string, DraftBase>> {
		const files: Record<string, DraftBase> = {};
		for (const [path, content] of (await readAllProjectFiles(dir)).contents) {
			const server = `server ${path}`;
			if (!draft.files.has(path)) draft.files.set(path, Buffer.from(server));
			files[path] = { server: hex(server), local: hex(content) };
		}
		await writeBases(dir, ctx.projectId, files, home);
		return files;
	}

	it('reads every syncable file with POSIX paths', async () => {
		const files = (await readAllProjectFiles(dir)).contents;
		expect([...files.keys()].sort()).toEqual([
			'tailwind.css',
			'templates/invoice/invoice.html',
		]);
	});

	it('start() reconciles a folder with no bases and sends nothing the draft already has', async () => {
		const { draft, syncer } = setup({
			'templates/invoice/invoice.html': '<h1>v1</h1>',
			'tailwind.css': 'body{}',
		});

		expect(await syncer.start()).toEqual({ changed: false, changedPaths: [] });
		expect(draft.bodies).toHaveLength(0);
		expect(Object.keys((await readBases(dir, ctx.projectId, home))!).sort()).toEqual([
			'tailwind.css',
			'templates/invoice/invoice.html',
		]);
	});

	it('start() sends the files changed since the stored local hashes', async () => {
		const { draft, syncer } = setup();
		const bases = await baseEverything(draft);
		await writeFile(join(dir, 'tailwind.css'), 'body{color:red}');

		const outcome = await syncer.start();

		expect(outcome.changedPaths).toEqual(['tailwind.css']);
		expect(draft.bodies).toHaveLength(1);
		expect(draft.bodies[0]!.modified).toEqual([
			{
				path: 'tailwind.css',
				encoding: 'utf8',
				content: 'body{color:red}',
				baseSha256: bases['tailwind.css']!.server,
			},
		]);
	});

	it('sends stored bases and null for new files', async () => {
		const { draft, syncer } = setup();
		const bases = await baseEverything(draft);
		await writeFile(join(dir, 'templates', 'invoice', 'invoice.html'), '<h1>v2</h1>');
		await writeFile(join(dir, 'templates', 'invoice', 'invoice.json'), '{}');
		const bytes = Buffer.from([0x00, 0x01, 0x00, 0x00, 0xff]);
		await mkdir(join(dir, 'assets', 'fonts'), { recursive: true });
		await writeFile(join(dir, 'assets', 'fonts', 'inter.ttf'), bytes);

		const outcome = await syncer.sync();

		expect(outcome.changed).toBe(true);
		expect(outcome.syncedAt).toBe('2026-12-03T10:00:00.000Z');
		expect(outcome.changedPaths.sort()).toEqual([
			'assets/fonts/inter.ttf',
			'templates/invoice/invoice.html',
			'templates/invoice/invoice.json',
		]);
		expect(draft.bodies).toHaveLength(1);
		expect(draft.bodies[0]!.added).toEqual([
			{
				path: 'assets/fonts/inter.ttf',
				encoding: 'base64',
				content: bytes.toString('base64'),
				baseSha256: null,
			},
			{ path: 'templates/invoice/invoice.json', encoding: 'utf8', content: '{}', baseSha256: null },
		]);
		expect(draft.bodies[0]!.modified).toEqual([
			{
				path: 'templates/invoice/invoice.html',
				encoding: 'utf8',
				content: '<h1>v2</h1>',
				baseSha256: bases['templates/invoice/invoice.html']!.server,
			},
		]);
		expect(draft.bodies[0]!.deleted).toEqual([]);
	});

	it('sends deletions with their base', async () => {
		const { draft, syncer } = setup();
		const bases = await baseEverything(draft);
		await rm(join(dir, 'tailwind.css'));
		const outcome = await syncer.sync();

		expect(outcome.changedPaths).toEqual(['tailwind.css']);
		expect(draft.bodies[0]!.deleted).toEqual([
			{ path: 'tailwind.css', baseSha256: bases['tailwind.css']!.server },
		]);
	});

	it("stores the answer's hashes", async () => {
		const { draft, syncer } = setup();
		await baseEverything(draft);
		await writeFile(join(dir, 'templates', 'invoice', 'invoice.html'), '<h1>v2</h1>');
		await rm(join(dir, 'tailwind.css'));

		await syncer.sync();

		expect(await readBases(dir, ctx.projectId, home)).toEqual({
			'templates/invoice/invoice.html': { server: hex('<h1>v2</h1>'), local: hex('<h1>v2</h1>') },
		});
		// The bases are current: nothing is left to send.
		expect((await syncer.sync()).changed).toBe(false);
	});

	it('forgets the bases when the answer has no hashes, so the next sync reconciles', async () => {
		const { draft, syncer } = setup();
		await baseEverything(draft);
		draft.legacyAnswers = true;
		await writeFile(join(dir, 'tailwind.css'), 'body{color:red}');

		await syncer.sync();

		expect(await readBases(dir, ctx.projectId, home)).toBeNull();
	});

	it('pauses conflicting paths and syncs the others next time', async () => {
		const { draft, syncer } = setup({ 'templates/invoice/invoice.html': '<h1>theirs</h1>' });
		await baseEverything(draft);
		await writeFile(join(dir, 'templates', 'invoice', 'invoice.html'), '<h1>mine</h1>');
		await writeFile(join(dir, 'tailwind.css'), 'body{color:red}');

		const err = await syncer.sync().catch((e: unknown) => e);

		expect(err).toBeInstanceOf(DraftConflictError);
		expect((err as DraftConflictError).conflicts).toEqual([
			{
				path: 'templates/invoice/invoice.html',
				remoteSha256: hex('<h1>theirs</h1>'),
				localSha256: hex('<h1>mine</h1>'),
			},
		]);
		expect(syncer.paused()).toEqual(['templates/invoice/invoice.html']);

		// The others go next time; the open conflict is reported again.
		const next = await syncer.sync().catch((e: unknown) => e);
		expect(next).toBeInstanceOf(SyncConflictError);
		expect((next as SyncConflictError).conflicts.map((c) => c.path)).toEqual([
			'templates/invoice/invoice.html',
		]);
		expect((next as SyncConflictError).outcome.changedPaths).toEqual(['tailwind.css']);
		expect(draft.bodies[1]!.modified.map((e) => e.path)).toEqual(['tailwind.css']);
		expect(draft.files.get('templates/invoice/invoice.html')!.toString()).toBe('<h1>theirs</h1>');
		expect(syncer.paused()).toEqual(['templates/invoice/invoice.html']);
	});

	it('reports an unresolved conflict again in a new syncer, until it is resolved', async () => {
		// A file only the draft has, found by the reconciliation and left alone.
		const { client } = setup({ 'partials/footer.html': '<footer/>' });
		const first = await createProjectSyncer({ cwd: dir, client, ctx, homeDir: home })
			.start()
			.catch((e: unknown) => e);
		// Not in this folder, and found by the reconciliation.
		const footer = {
			path: 'partials/footer.html',
			remoteSha256: hex('<footer/>'),
			localSha256: null,
			reconciled: true,
		};
		expect((first as DraftConflictError).conflicts).toEqual([footer]);

		const later = createProjectSyncer({ cwd: dir, client, ctx, homeDir: home });
		const again = await later.sync().catch((e: unknown) => e);
		expect((again as DraftConflictError).conflicts).toEqual([footer]);
		expect(later.paused()).toEqual(['partials/footer.html']);

		// A later process takes the cloud's file.
		const open = await resolveConflicts(
			ctx,
			dir,
			client,
			[{ path: 'partials/footer.html', remoteSha256: hex('<footer/>'), choice: 'theirs' }],
			home
		);
		expect(open).toEqual([]);
		expect(await readFile(join(dir, 'partials', 'footer.html'), 'utf-8')).toBe('<footer/>');
		const resolved = createProjectSyncer({ cwd: dir, client, ctx, homeDir: home });
		expect(await resolved.sync()).toEqual({ changed: false, changedPaths: [] });
		expect(resolved.paused()).toEqual([]);
	});

	it('reports a reconciliation conflict on the next sync after a failed one', async () => {
		const { draft } = setup({ 'tailwind.css': 'body{color:blue}' });
		let fail = true;
		const failing = createFakeApiClient({
			...draft.api,
			patchFiles: async (...args) => {
				if (fail) throw new ApiError('INTERNAL_ERROR', 500, 'boom');
				return draft.api.patchFiles(...args);
			},
		});
		const syncer = createProjectSyncer({ cwd: dir, client: failing, ctx, homeDir: home });

		// The reconciliation pauses tailwind.css, then the upload of the rest fails.
		await expect(syncer.start()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
		fail = false;

		const err = await syncer.sync().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SyncConflictError);
		expect((err as SyncConflictError).conflicts).toEqual([
			{
				path: 'tailwind.css',
				remoteSha256: hex('body{color:blue}'),
				localSha256: hex('body{}'),
				reconciled: true,
			},
		]);
		expect(draft.files.get('templates/invoice/invoice.html')!.toString()).toBe('<h1>v1</h1>');
	});

	it('deletes a template and its mock with their bases: a changed mock conflicts', async () => {
		const html = 'templates/invoice/invoice.html';
		const mock = 'templates/invoice/invoice.json';
		await writeFile(join(dir, mock), '{"a":1}');
		const { draft, syncer } = setup();
		await baseEverything(draft);
		draft.files.set(mock, Buffer.from('{"a":2}')); // someone changed the mock
		await rm(join(dir, html));
		await rm(join(dir, mock));

		const err = await syncer.sync().catch((e: unknown) => e);

		expect(draft.bodies[0]!.deleted).toEqual([
			{ path: html, baseSha256: hex(`server ${html}`) },
			{ path: mock, baseSha256: hex(`server ${mock}`) },
		]);
		// Deleted here: keeping mine deletes it from the draft.
		expect((err as DraftConflictError).conflicts).toEqual([
			{ path: mock, remoteSha256: hex('{"a":2}'), localSha256: null },
		]);
		expect(draft.files.get(mock)!.toString()).toBe('{"a":2}');
		expect(draft.files.has(html)).toBe(true);

		// The mock is paused: the template's deletion waits for it.
		await syncer.sync().catch(() => {});
		expect(draft.bodies).toHaveLength(1);
	});

	it('holds back the deletion of a template whose mock is still on disk', async () => {
		const html = 'templates/invoice/invoice.html';
		const mock = 'templates/invoice/invoice.json';
		await writeFile(join(dir, mock), '{}');
		const { draft, syncer } = setup();
		await baseEverything(draft);
		await rm(join(dir, html));

		expect(await syncer.sync()).toEqual({ changed: false, changedPaths: [] });
		expect(draft.bodies).toHaveLength(0);
		expect(draft.files.has(html)).toBe(true);
		expect(draft.files.has(mock)).toBe(true);

		// Once the mock goes too, the pair is deleted together.
		await rm(join(dir, mock));
		expect((await syncer.sync()).changedPaths.sort()).toEqual([html, mock]);
		expect(draft.files.has(html)).toBe(false);
	});

	it('names a held-back template deletion once', async () => {
		const html = 'templates/invoice/invoice.html';
		const mock = 'templates/invoice/invoice.json';
		await writeFile(join(dir, mock), '{}');
		const draft = createFakeDraft();
		vi.stubGlobal('fetch', draft.fetch);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const syncer = createProjectSyncer({
			cwd: dir,
			client: createFakeApiClient(draft.api),
			ctx,
			homeDir: home,
		});
		await baseEverything(draft);
		await rm(join(dir, html));

		await syncer.sync();
		await syncer.sync();

		expect(warn.mock.calls.map(([m]) => String(m))).toEqual([
			`⚠ ${html} stays in the draft while ${mock} exists; delete both to remove the template.`,
		]);
		warn.mockRestore();
	});

	it('sends a null base for the mock of a template that never had one', async () => {
		const html = 'templates/invoice/invoice.html';
		const { draft, syncer } = setup();
		await baseEverything(draft);
		await rm(join(dir, html));

		await syncer.sync();

		expect(draft.bodies[0]!.deleted).toEqual([
			{ path: html, baseSha256: hex(`server ${html}`) },
			{ path: 'templates/invoice/invoice.json', baseSha256: null },
		]);
	});

	it('clears a pending conflict once the file is gone on both sides', async () => {
		const { draft, client } = setup({ 'partials/footer.html': '<footer/>' });
		await createProjectSyncer({ cwd: dir, client, ctx, homeDir: home })
			.start()
			.catch(() => {});
		draft.files.delete('partials/footer.html');

		const later = createProjectSyncer({ cwd: dir, client, ctx, homeDir: home });
		expect(await later.sync()).toEqual({ changed: false, changedPaths: [] });
		expect(later.paused()).toEqual([]);
		expect(await readPending(dir, ctx.projectId, home)).toEqual([]);
	});

	it('reports a pending conflict with the hash the draft has now', async () => {
		const { draft, client } = setup({ 'partials/footer.html': '<footer/>' });
		await createProjectSyncer({ cwd: dir, client, ctx, homeDir: home })
			.start()
			.catch(() => {});
		draft.files.set('partials/footer.html', Buffer.from('<footer>v2</footer>'));

		const err = await createProjectSyncer({ cwd: dir, client, ctx, homeDir: home })
			.sync()
			.catch((e: unknown) => e);
		const [conflict] = (err as SyncConflictError).conflicts;
		expect(conflict).toEqual({
			path: 'partials/footer.html',
			remoteSha256: hex('<footer>v2</footer>'),
			localSha256: null,
			reconciled: true,
		});

		// Taking the cloud's with the reported hash succeeds at once.
		const open = await resolveConflicts(
			ctx,
			dir,
			client,
			[{ ...conflict!, choice: 'theirs' }],
			home
		);
		expect(open).toEqual([]);
		expect(await readFile(join(dir, 'partials', 'footer.html'), 'utf-8')).toBe(
			'<footer>v2</footer>'
		);
	});

	it('removes the base of a mock deleted with its template', async () => {
		const html = 'templates/invoice/invoice.html';
		const mock = 'templates/invoice/invoice.json';
		await writeFile(join(dir, mock), '{}');
		const { draft, syncer } = setup();
		await baseEverything(draft);
		await rm(join(dir, 'templates', 'invoice'), { recursive: true });

		const outcome = await syncer.sync();

		expect(outcome.changedPaths.sort()).toEqual([html, mock]);
		expect(draft.files.has(mock)).toBe(false);
		expect(Object.keys((await readBases(dir, ctx.projectId, home))!)).toEqual(['tailwind.css']);
	});

	it('reports only the conflicts that did not settle when the retries run out', async () => {
		const { draft } = setup();
		await baseEverything(draft);
		await writeFile(join(dir, 'tailwind.css'), 'body{color:red}');
		await writeFile(join(dir, 'templates', 'invoice', 'invoice.html'), '<h1>v2</h1>');
		await mkdir(join(dir, 'partials'));
		await writeFile(join(dir, 'partials', 'a.html'), '<a/>');
		// A draft that, each time, already holds one of the files sent: every
		// conflict settles, one per round, until the retries run out.
		const stubborn = createFakeApiClient({
			...draft.api,
			patchFiles: async (_s, _o, _p, body) => {
				const [first] = [...body.added, ...body.modified];
				throw new DraftConflictError('conflict', undefined, {
					conflicts: [{ path: first!.path, remoteSha256: hex(first!.content) }],
				});
			},
		});
		const syncer = createProjectSyncer({ cwd: dir, client: stubborn, ctx, homeDir: home });

		const err = await syncer.sync().catch((e: unknown) => e);

		expect(err).not.toBeInstanceOf(DraftConflictError);
		expect(err).toBeInstanceOf(ApiError);
		expect(syncer.paused()).toEqual([]);
	});

	it('drops a conflict whose remote hash equals the local file', async () => {
		// The server wrote the last sync, but the answer never reached the client.
		const { draft, syncer } = setup({ 'templates/invoice/invoice.html': '<h1>v2</h1>' });
		await baseEverything(draft);
		await writeFile(join(dir, 'templates', 'invoice', 'invoice.html'), '<h1>v2</h1>');
		await writeFile(join(dir, 'tailwind.css'), 'body{color:red}');

		const outcome = await syncer.sync();

		expect(syncer.paused()).toEqual([]);
		expect(outcome.changedPaths).toEqual(['tailwind.css']);
		expect(draft.files.get('tailwind.css')!.toString()).toBe('body{color:red}');
		expect((await readBases(dir, ctx.projectId, home))!['templates/invoice/invoice.html']).toEqual(
			{ server: hex('<h1>v2</h1>'), local: hex('<h1>v2</h1>') }
		);
	});

	it('leaves a non-portable file out of the sync and names it once', async () => {
		const named: string[] = [];
		const { draft, syncer } = setup({}, (p) => named.push(p));
		await baseEverything(draft);
		await mkdir(join(dir, 'templates', 'con'), { recursive: true });
		await writeFile(join(dir, 'templates', 'con', 'con.html'), '<p/>');

		expect((await syncer.sync()).changed).toBe(false);
		await writeFile(join(dir, 'tailwind.css'), 'body{color:red}');
		await syncer.sync();

		expect(named).toEqual(['templates/con/con.html']);
		expect(draft.bodies).toHaveLength(1);
		expect(draft.bodies[0]!.added).toEqual([]);
		expect(draft.bodies[0]!.deleted).toEqual([]);
	});

	it('skips files outside the accepted file set', async () => {
		await mkdir(join(dir, 'notes'));
		await writeFile(join(dir, 'notes', 'new.json'), '{}');
		await writeFile(join(dir, 'styles.css'), 'a{}');
		await writeFile(join(dir, '.env'), 'TOKEN=x');
		await writeFile(join(dir, 'templates', 'invoice', 'notes.md'), '# notes');

		const files = (await readAllProjectFiles(dir)).contents;
		expect([...files.keys()].sort()).toEqual([
			'tailwind.css',
			'templates/invoice/invoice.html',
		]);
	});

	it('reads the text files, honouring .gitignore, and leaves out what the cloud refuses', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await mkdir(join(dir, 'docs', 'private'), { recursive: true });
		await writeFile(join(dir, '.gitignore'), 'private/\nnotes-*.md\n!notes-keep.md\n');
		await writeFile(join(dir, 'README.md'), '# notes é');
		await writeFile(join(dir, 'notes-draft.md'), '# draft');
		await writeFile(join(dir, 'notes-keep.md'), '# keep');
		await writeFile(join(dir, 'docs', 'private', 'a.md'), '# private');
		await writeFile(join(dir, 'docs', 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
		await writeFile(join(dir, 'gcp.json'), '{ "type": "service_account", "private_key": "x" }');
		try {
			const { contents, skipped } = await readAllProjectFiles(dir);
			expect([...contents.keys()].sort()).toEqual([
				'.gitignore',
				'README.md',
				'notes-keep.md',
				'tailwind.css',
				'templates/invoice/invoice.html',
			]);
			expect(contents.get('README.md')).toBe('# notes é');
			expect(skipped.sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
				{ path: 'docs/latin1.txt', reason: 'not-utf8' },
				{ path: 'gcp.json', reason: 'credential' },
				{ path: 'notes-draft.md', reason: 'ignored' },
			]);
			const messages = warn.mock.calls.map(([msg]) => String(msg)).join('\n');
			expect(messages).toContain('docs/latin1.txt is not synchronised: it is not UTF-8 text');
			expect(messages).toContain('gcp.json is not synchronised: it holds a cloud credential');
			expect(messages).not.toContain('private');
		} finally {
			warn.mockRestore();
		}
	});

	it('leaves out a non-image file of assets/images or assets/icons and names it once', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await mkdir(join(dir, 'assets', 'images'), { recursive: true });
		await mkdir(join(dir, 'assets', 'icons'), { recursive: true });
		await writeFile(join(dir, 'assets', 'images', 'x.sqlite'), 'db');
		await writeFile(join(dir, 'assets', 'images', 'logo.PNG'), 'png');
		for (const junk of ['.DS_Store', '.gitkeep', '.keep', 'Thumbs.db', 'desktop.ini']) {
			await writeFile(join(dir, 'assets', 'images', junk), '');
		}
		await writeFile(join(dir, 'templates', 'invoice', 'notes.md'), '# notes');
		await writeFile(join(dir, 'assets', 'icons', 'x.sh'), 'echo hi');
		await writeFile(join(dir, 'assets', 'icons', 'x\u001b[2J.sh'), 'echo hi');

		try {
			const files = (await readAllProjectFiles(dir)).contents;
			await readAllProjectFiles(dir);

			expect([...files.keys()].sort()).toEqual([
				'assets/images/logo.PNG',
				'tailwind.css',
				'templates/invoice/invoice.html',
			]);
			const messages = warn.mock.calls.map(([msg]) => String(msg));
			expect(messages.join('\n')).not.toContain('\u001b');
			expect(messages).toEqual([
				expect.stringContaining('assets/icons/x [2J.sh is not'),
				expect.stringContaining('assets/icons/x.sh is not'),
				expect.stringContaining('assets/images/x.sqlite is not'),
			]);
			expect(messages[0]).toContain('png, jpg, jpeg, gif, webp, svg');
		} finally {
			warn.mockRestore();
		}
	});
});

describe('isInIgnoredProjectDirectory', () => {
	it.each(['node_modules', '.git', 'output', 'dist', '.poli', 'templates/invoice/.poli', 'assets\\dist'])(
		'prunes %s',
		(path) => {
			expect(isInIgnoredProjectDirectory(path)).toBe(true);
		}
	);

	it.each(['', 'templates', 'templates/invoice', 'assets/images', 'home'])('enters %s', (path) => {
		expect(isInIgnoredProjectDirectory(path)).toBe(false);
	});
});

describe('shouldIgnoreProjectPath — API allowlist', () => {
	it.each([
		'poli-page.json',
		'tailwind.css',
		'templates/invoice/invoice.html',
		'templates/invoice/invoice.json',
		'templates/invoice/tailwind-additions.css',
		'partials/header.html',
		'assets/fonts/dm-sans.woff2',
		'assets/images/logo.svg',
		'.gitignore',
		'README.md',
		'notes.txt',
		'docs/setup.md',
	])('syncs %s', (path) => {
		expect(shouldIgnoreProjectPath(path)).toBe(false);
	});

	// The API refuses anything outside its allowlist with a 400, which fails
	// the whole batch.
	it.each([
		'.env',
		'templates/invoice/invoice.json.scaffold.bak',
		'styles.css',
		'notes/todo.txt',
		'templates/invoice/notes.md',
		'assets/fonts/readme.txt',
		'.poli/state.json',
		'templates/invoice/.poli/cache.html',
		'templates/invoice/dist/invoice.html',
	])('skips %s', (path) => {
		expect(shouldIgnoreProjectPath(path)).toBe(true);
	});
});

describe('UnresolvedConflictsError', () => {
	it('names each path and the poli sync commands, with -- before the paths', () => {
		const err = new UnresolvedConflictsError([
			{ path: 'tailwind.css', remoteSha256: null },
			{ path: "partials/it's\nmine.html", remoteSha256: null },
		]);

		expect(err.exitCode).toBe(7);
		expect(err.message.split('\n')).toEqual([
			'2 file(s) changed both here and in the cloud draft since the last sync:',
			'  tailwind.css',
			"  partials/it's mine.html",
			'Keep your version:',
			"  poli sync --keep-mine -- tailwind.css 'partials/it'\\''s mine.html'",
			"Or take the cloud's:",
			"  poli sync --take-theirs -- tailwind.css 'partials/it'\\''s mine.html'",
		]);
	});

	it('marks a file this folder does not have: keep-mine deletes it from the draft', () => {
		const err = new UnresolvedConflictsError([
			{ path: 'partials/footer.html', remoteSha256: 'a'.repeat(64), localSha256: null },
			{ path: 'tailwind.css', remoteSha256: 'a'.repeat(64), localSha256: 'b'.repeat(64) },
		]);

		expect(err.message.split('\n').slice(0, 3)).toEqual([
			'2 file(s) changed both here and in the cloud draft since the last sync:',
			'  partials/footer.html (not in this folder: keep-mine deletes it from the draft)',
			'  tailwind.css',
		]);
	});

	it('says files found by the reconciliation differ from the cloud draft', () => {
		const err = new UnresolvedConflictsError([
			{ path: 'tailwind.css', remoteSha256: 'a'.repeat(64), localSha256: 'b'.repeat(64), reconciled: true },
		]);

		expect(err.message.split('\n')[0]).toBe('1 file(s) differ from the cloud draft:');
	});
});
