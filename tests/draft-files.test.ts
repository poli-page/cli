import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	DownloadError,
	downloadDraftFile,
	reconcileDraft,
	resolveConflicts,
} from '../src/draft-files.js';
import type { DraftFile } from '../src/api-client.js';
import type { CloudContext } from '../src/cloud-context.js';
import { readBases, readPending } from '../src/draft-bases.js';
import { errorToExitCode } from '../src/exit-codes.js';
import { createProjectSyncer } from '../src/project-sync.js';
import { createFakeApiClient } from './helpers/fake-api-client.js';
import { createFakeDraft } from './helpers/fake-draft.js';

function sha(bytes: Buffer): string {
	return createHash('sha256').update(bytes).digest('hex');
}

const BYTES = Buffer.from('<h1>{{ title }}</h1>');

function draftFile(overrides: Partial<DraftFile> = {}): DraftFile {
	return {
		path: 'templates/invoice/invoice.html',
		size: BYTES.length,
		sha256: sha(BYTES),
		url: 'https://files.example/first?X-Amz-Signature=secret',
		expiresAt: '2099-01-01T00:00:00.000Z',
		...overrides,
	};
}

function fetchAnswering(...answers: Array<() => Response>) {
	const fn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
		const next = answers.shift();
		if (!next) throw new Error('unexpected fetch');
		return next();
	});
	return fn;
}

const ok = (body: BodyInit | null = BYTES) => () => new Response(body, { status: 200 });
const status = (code: number) => () => new Response('denied', { status: code });

async function failure(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (err) {
		return err as Error;
	}
	throw new Error('expected a failure');
}

describe('downloadDraftFile', () => {
	it('returns the bytes when size and hash match, without auth and without redirects', async () => {
		const fetchFn = fetchAnswering(ok());
		const relist = vi.fn(async () => []);

		const bytes = await downloadDraftFile(draftFile(), relist, fetchFn as typeof fetch);

		expect(bytes.equals(BYTES)).toBe(true);
		expect(relist).not.toHaveBeenCalled();
		const [url, init] = fetchFn.mock.calls[0]!;
		expect(url).toBe('https://files.example/first?X-Amz-Signature=secret');
		expect(init?.redirect).toBe('error');
		expect(init?.headers).toBeUndefined();
		expect(init?.signal).toBeInstanceOf(AbortSignal);
	});

	it('fails on a hash mismatch, naming the path only', async () => {
		const other = Buffer.from('<h1>{{ tampered }}</h1>'.slice(0, BYTES.length));
		const err = await failure(
			downloadDraftFile(draftFile(), async () => [], fetchAnswering(ok(other)) as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(errorToExitCode(err)).toBe(3);
		expect(err.message).toContain('templates/invoice/invoice.html');
		expect(err.message).not.toContain('files.example');
		expect(err.message).not.toContain('secret');
	});

	it('fails when the body is shorter than the listed size', async () => {
		const err = await failure(
			downloadDraftFile(
				draftFile(),
				async () => [],
				fetchAnswering(ok(BYTES.subarray(0, 3))) as typeof fetch
			)
		);
		expect(err).toBeInstanceOf(DownloadError);
	});

	it('stops reading once the body exceeds the listed size', async () => {
		let pulled = 0;
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(new Uint8Array(1024));
			},
		});
		const err = await failure(
			downloadDraftFile(draftFile(), async () => [], fetchAnswering(ok(endless)) as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(pulled).toBeLessThan(5);
	});

	it('fails on a non-403 error status without listing again', async () => {
		const relist = vi.fn(async () => [draftFile()]);
		const err = await failure(
			downloadDraftFile(draftFile(), relist, fetchAnswering(status(500)) as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(relist).not.toHaveBeenCalled();
	});

	it('fails when the request itself fails, without quoting the URL', async () => {
		const fetchFn = vi.fn(async () => {
			throw new TypeError('fetch failed https://files.example/first?X-Amz-Signature=secret');
		});
		const err = await failure(
			downloadDraftFile(draftFile(), async () => [], fetchFn as unknown as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(err.message).not.toContain('secret');
	});

	it('lists again once on 403 and retries with the new URL', async () => {
		const fresh = draftFile({ url: 'https://files.example/second' });
		const relist = vi.fn(async () => [fresh]);
		const fetchFn = fetchAnswering(status(403), ok());

		const bytes = await downloadDraftFile(draftFile(), relist, fetchFn as typeof fetch);

		expect(bytes.equals(BYTES)).toBe(true);
		expect(relist).toHaveBeenCalledTimes(1);
		expect(fetchFn.mock.calls[1]![0]).toBe('https://files.example/second');
	});

	it('fails on a second 403', async () => {
		const relist = vi.fn(async () => [draftFile({ url: 'https://files.example/second' })]);
		const err = await failure(
			downloadDraftFile(
				draftFile(),
				relist,
				fetchAnswering(status(403), status(403)) as typeof fetch
			)
		);
		expect(err).toBeInstanceOf(DownloadError);
		expect(relist).toHaveBeenCalledTimes(1);
	});

	it('fails when the file changed between the two listings', async () => {
		const changed = Buffer.from('<h1>changed</h1>');
		const relist = vi.fn(async () => [
			draftFile({ url: 'https://files.example/second', size: changed.length, sha256: sha(changed) }),
		]);
		const fetchFn = fetchAnswering(status(403), ok(changed));
		const err = await failure(downloadDraftFile(draftFile(), relist, fetchFn as typeof fetch));
		expect(err).toBeInstanceOf(DownloadError);
		expect(fetchFn).toHaveBeenCalledTimes(1);
	});

	it('fails when the file is gone from the second listing', async () => {
		const err = await failure(
			downloadDraftFile(draftFile(), async () => [], fetchAnswering(status(403)) as typeof fetch)
		);
		expect(err).toBeInstanceOf(DownloadError);
	});
});

const PROJECT_ID = '8274f64d-4ea2-4f96-b596-5727a7b17268';
const syncCtx: CloudContext = {
	session: 'sess',
	orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
	orgSlug: 'acme',
	projectId: PROJECT_ID,
	projectSlug: 'demo',
};

const hex = (content: string | Buffer) => sha(Buffer.from(content));

describe('draft reconciliation and resolution', () => {
	let dir: string;
	let home: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'poli-reconcile-'));
		home = await mkdtemp(join(tmpdir(), 'poli-home-'));
		await mkdir(join(dir, 'templates', 'invoice'), { recursive: true });
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		await rm(dir, { recursive: true, force: true });
		await rm(home, { recursive: true, force: true });
	});

	function useDraft(initial: Record<string, string | Buffer>) {
		const draft = createFakeDraft(initial);
		vi.stubGlobal('fetch', draft.fetch);
		return { draft, client: createFakeApiClient(draft.api) };
	}

	const localManifest = {
		project: { name: 'Demo' },
		templates: [{ name: 'invoice', template: 'templates/invoice/invoice.html' }],
		cloud: { orgSlug: 'acme', projectSlug: 'demo', projectId: PROJECT_ID },
		editor: { theme: 'dark' },
	};

	describe('reconcileDraft', () => {
		it('records a base for an identical file', async () => {
			await writeFile(join(dir, 'templates/invoice/invoice.html'), '<h1>v1</h1>');
			const { client, draft } = useDraft({ 'templates/invoice/invoice.html': '<h1>v1</h1>' });

			expect(await reconcileDraft(syncCtx, dir, client, home)).toEqual([]);

			expect(await readBases(dir, PROJECT_ID, home)).toEqual({
				'templates/invoice/invoice.html': {
					server: hex('<h1>v1</h1>'),
					local: hex('<h1>v1</h1>'),
				},
			});
			expect(draft.bodies).toHaveLength(0);
		});

		it('records a base for an equivalent manifest', async () => {
			const local = JSON.stringify(localManifest, null, '\t') + '\n';
			const { cloud: _cloud, editor: _editor, ...stored } = localManifest;
			const server = JSON.stringify(stored, null, 2);
			await writeFile(join(dir, 'poli-page.json'), local);
			const { client } = useDraft({ 'poli-page.json': server });

			expect(await reconcileDraft(syncCtx, dir, client, home)).toEqual([]);

			expect(await readBases(dir, PROJECT_ID, home)).toEqual({
				'poli-page.json': { server: hex(server), local: hex(local) },
			});
		});

		it('reports a changed file and a server-only file as conflicts', async () => {
			await writeFile(join(dir, 'templates/invoice/invoice.html'), '<h1>mine</h1>');
			const { client } = useDraft({
				'templates/invoice/invoice.html': '<h1>theirs</h1>',
				'partials/footer.html': '<footer/>',
			});

			expect(await reconcileDraft(syncCtx, dir, client, home)).toEqual([
				{ path: 'partials/footer.html', remoteSha256: hex('<footer/>') },
				{ path: 'templates/invoice/invoice.html', remoteSha256: hex('<h1>theirs</h1>') },
			]);
			expect(await readBases(dir, PROJECT_ID, home)).toEqual({});
		});

		it('leaves a local-only file unbased', async () => {
			await writeFile(join(dir, 'tailwind.css'), 'body{}');
			const { client } = useDraft({});

			expect(await reconcileDraft(syncCtx, dir, client, home)).toEqual([]);
			expect(await readBases(dir, PROJECT_ID, home)).toEqual({});
		});
	});

	describe('resolveConflicts', () => {
		const path = 'templates/invoice/invoice.html';

		it('keep mine sends the file with the remote base', async () => {
			await writeFile(join(dir, path), '<h1>mine</h1>');
			const { client, draft } = useDraft({ [path]: '<h1>theirs</h1>' });
			const [conflict] = await reconcileDraft(syncCtx, dir, client, home);

			await resolveConflicts(syncCtx, dir, client, [{ ...conflict!, choice: 'mine' }], home);
			const syncer = createProjectSyncer({ cwd: dir, client, ctx: syncCtx, homeDir: home });
			await syncer.sync();

			expect(draft.bodies).toHaveLength(1);
			expect(draft.bodies[0]!.modified).toEqual([
				{
					path,
					encoding: 'utf8',
					content: '<h1>mine</h1>',
					baseSha256: hex('<h1>theirs</h1>'),
				},
			]);
			expect(draft.files.get(path)!.toString()).toBe('<h1>mine</h1>');
		});

		it('take theirs writes the server file', async () => {
			await writeFile(join(dir, path), '<h1>mine</h1>');
			const { client, draft } = useDraft({ [path]: '<h1>theirs</h1>' });
			const [conflict] = await reconcileDraft(syncCtx, dir, client, home);

			const theirs = [{ ...conflict!, choice: 'theirs' as const }];
			expect(await resolveConflicts(syncCtx, dir, client, theirs, home)).toEqual([]);

			expect(await readFile(join(dir, path), 'utf-8')).toBe('<h1>theirs</h1>');
			expect(await readBases(dir, PROJECT_ID, home)).toEqual({
				[path]: { server: hex('<h1>theirs</h1>'), local: hex('<h1>theirs</h1>') },
			});
			const syncer = createProjectSyncer({ cwd: dir, client, ctx: syncCtx, homeDir: home });
			expect((await syncer.sync()).changed).toBe(false);
			expect(draft.bodies).toHaveLength(0);
		});

		it('take theirs refuses a file changed again in the cloud', async () => {
			await writeFile(join(dir, path), '<h1>mine</h1>');
			const { client, draft } = useDraft({ [path]: '<h1>theirs</h1>' });
			const [conflict] = await reconcileDraft(syncCtx, dir, client, home);
			draft.files.set(path, Buffer.from('<h1>theirs again</h1>'));

			const theirs = [{ ...conflict!, choice: 'theirs' as const }];
			expect(await resolveConflicts(syncCtx, dir, client, theirs, home)).toEqual([{ path, remoteSha256: hex('<h1>theirs again</h1>') }]);

			expect(await readFile(join(dir, path), 'utf-8')).toBe('<h1>mine</h1>');
			expect(await readBases(dir, PROJECT_ID, home)).toEqual({});
		});

		it('take theirs writes a file whose name has a space', async () => {
			const logo = 'assets/images/my logo.png';
			const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x80]);
			const { client } = useDraft({ [logo]: bytes });
			const [conflict] = await reconcileDraft(syncCtx, dir, client, home);

			const theirs = [{ ...conflict!, choice: 'theirs' as const }];
			await resolveConflicts(syncCtx, dir, client, theirs, home);

			expect((await readFile(join(dir, logo))).equals(bytes)).toBe(true);
			expect(await readBases(dir, PROJECT_ID, home)).toEqual({
				[logo]: { server: hex(bytes), local: hex(bytes) },
			});
		});

		it('refuses a path outside the project and writes nothing', async () => {
			const { client } = useDraft({});
			await reconcileDraft(syncCtx, dir, client, home);

			await expect(
				resolveConflicts(
					syncCtx,
					dir,
					client,
					[{ path: 'templates/../../x.html', remoteSha256: null, choice: 'theirs' }],
					home
				)
			).rejects.toThrow(/will not write/);
			expect(await readBases(dir, PROJECT_ID, home)).toEqual({});
		});

		it('take theirs refuses a file changed locally since the conflict', async () => {
			await writeFile(join(dir, path), '<h1>mine</h1>');
			const { client } = useDraft({ [path]: '<h1>theirs</h1>' });
			const [conflict] = await reconcileDraft(syncCtx, dir, client, home);
			await writeFile(join(dir, path), '<h1>mine, edited after the prompt</h1>');

			const theirs = [{ ...conflict!, choice: 'theirs' as const }];
			expect(await resolveConflicts(syncCtx, dir, client, theirs, home)).toEqual([conflict]);

			expect(await readFile(join(dir, path), 'utf-8')).toBe(
				'<h1>mine, edited after the prompt</h1>'
			);
			expect(await readBases(dir, PROJECT_ID, home)).toEqual({});
			expect((await readPending(dir, PROJECT_ID, home))!.map((p) => p.path)).toEqual([path]);
		});

		it('writes nothing for a folder with no entry, so the next sync reconciles', async () => {
			await writeFile(join(dir, path), '<h1>mine</h1>');
			const { client } = useDraft({ [path]: '<h1>theirs</h1>' });
			const conflict = { path, remoteSha256: hex('<h1>theirs</h1>') };

			const open = await resolveConflicts(
				syncCtx,
				dir,
				client,
				[{ ...conflict, choice: 'theirs' }],
				home
			);

			expect(open).toEqual([conflict]);
			expect(await readFile(join(dir, path), 'utf-8')).toBe('<h1>mine</h1>');
			expect(await readBases(dir, PROJECT_ID, home)).toBeNull();
		});

		it('removes resolved conflicts from the pending ones', async () => {
			await writeFile(join(dir, path), '<h1>mine</h1>');
			const { client } = useDraft({
				[path]: '<h1>theirs</h1>',
				'partials/footer.html': '<footer/>',
			});
			const conflicts = await reconcileDraft(syncCtx, dir, client, home);
			expect((await readPending(dir, PROJECT_ID, home))!.map((p) => p.path)).toEqual([
				'partials/footer.html',
				path,
			]);

			const mine = [{ ...conflicts[1]!, choice: 'mine' as const }];
			await resolveConflicts(syncCtx, dir, client, mine, home);

			expect((await readPending(dir, PROJECT_ID, home))!.map((p) => p.path)).toEqual([
				'partials/footer.html',
			]);
		});

		it('take theirs keeps cloud in the manifest', async () => {
			await writeFile(join(dir, 'poli-page.json'), JSON.stringify(localManifest, null, '\t'));
			const server = JSON.stringify({
				project: { name: 'Renamed' },
				engine: { paginationOptions: { orphanThreshold: 3 } },
				templates: [
					{ name: 'invoice', template: 'templates/invoice/invoice.html', format: 'A4' },
				],
			});
			const { client } = useDraft({ 'poli-page.json': server });
			const [conflict] = await reconcileDraft(syncCtx, dir, client, home);
			expect(conflict!.path).toBe('poli-page.json');

			const theirs = [{ ...conflict!, choice: 'theirs' as const }];
			await resolveConflicts(syncCtx, dir, client, theirs, home);

			const written = await readFile(join(dir, 'poli-page.json'), 'utf-8');
			expect(JSON.parse(written)).toEqual({
				project: { name: 'Renamed' },
				templates: [
					{ name: 'invoice', template: 'templates/invoice/invoice.html', format: 'A4' },
				],
				cloud: localManifest.cloud,
				editor: { theme: 'dark' },
				engine: { paginationOptions: { orphanThreshold: 3 } },
			});
			expect(await readBases(dir, PROJECT_ID, home)).toEqual({
				'poli-page.json': { server: hex(server), local: hex(written) },
			});
		});

		it('take theirs deletes a file deleted in the cloud', async () => {
			await writeFile(join(dir, path), '<h1>v1</h1>');
			const { client, draft } = useDraft({ [path]: '<h1>v1</h1>' });
			await reconcileDraft(syncCtx, dir, client, home);
			draft.files.delete(path);
			await writeFile(join(dir, path), '<h1>v2</h1>');

			await resolveConflicts(
				syncCtx,
				dir,
				client,
				[{ path, remoteSha256: null, choice: 'theirs' }],
				home
			);

			await expect(readFile(join(dir, path))).rejects.toMatchObject({ code: 'ENOENT' });
			expect(await readBases(dir, PROJECT_ID, home)).toEqual({});
		});
	});
});
