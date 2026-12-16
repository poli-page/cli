import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError, type PatchFilesBody, type PreparedUpload } from '../src/api-client.js';
import type { CloudContext } from '../src/cloud-context.js';
import { createProjectSyncer } from '../src/project-sync.js';
import {
	INLINE_SYNC_MAX_BYTES,
	patchDraft,
	putStagedFile,
	stageFiles,
	type StagedFile,
} from '../src/staged-upload.js';
import { createFakeApiClient } from './helpers/fake-api-client.js';
import { createFakeDraft } from './helpers/fake-draft.js';

const ctx: CloudContext = {
	session: 'sess',
	orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
	orgSlug: 'acme',
	projectId: '8274f64d-4ea2-4f96-b596-5727a7b17268',
	projectSlug: 'demo',
};

function sha(bytes: Buffer): string {
	return createHash('sha256').update(bytes).digest('hex');
}

function staged(path: string, text: string): StagedFile {
	const bytes = Buffer.from(text);
	return { path, size: bytes.length, sha256: sha(bytes), bytes };
}

function prepared(uploadId: string, files: { path: string }[]): PreparedUpload {
	return {
		uploadId,
		reused: [],
		files: files.map((f) => ({
			path: f.path,
			url: `https://s3.test/${uploadId}/${f.path}`,
			headers: {},
		})),
	};
}

describe('stageFiles', () => {
	it('prepares again once when a URL expired, then fails on a second expiry', async () => {
		const prepares: string[] = [];
		const prepare = async (files: { path: string }[]) => {
			prepares.push(`u${prepares.length + 1}`);
			return prepared(prepares.at(-1)!, files);
		};
		const put = vi.fn(async (file: { url: string }) =>
			file.url.includes('/u1/') ? ('expired' as const) : ('ok' as const)
		);

		const upload = await stageFiles(prepare, [staged('README.md', '# a')], put);
		expect(upload.uploadId).toBe('u2');

		const always = vi.fn(async () => 'expired' as const);
		await expect(
			stageFiles(prepare, [staged('README.md', '# a')], always)
		).rejects.toMatchObject({
			exitCode: 3,
			message: expect.stringContaining('README.md'),
		});
	});

	it('sends only the files the answer has a URL for', async () => {
		const put = vi.fn(async () => 'ok' as const);
		await stageFiles(
			async () => ({ ...prepared('u1', [{ path: 'a.md' }]), reused: ['b.md'] }),
			[staged('a.md', 'a'), staged('b.md', 'b')],
			put
		);
		expect(put).toHaveBeenCalledTimes(1);
	});
});

describe('patchDraft', () => {
	const small: PatchFilesBody = {
		added: [{ path: 'README.md', encoding: 'utf8', content: '# a', baseSha256: null }],
		modified: [],
		deleted: [],
	};

	it('sends a small sync inline, without a prepare', async () => {
		const prepare = vi.fn();
		const patch = vi.fn(async () => ({ syncedAt: 'now', files: [] }));
		await patchDraft(prepare, patch, small);
		expect(prepare).not.toHaveBeenCalled();
		expect(patch).toHaveBeenCalledWith(small);
	});

	it('stages again once when the commit finds the upload closed', async () => {
		const big = 'x'.repeat(INLINE_SYNC_MAX_BYTES);
		const body: PatchFilesBody = {
			added: [{ path: 'docs/big.md', encoding: 'utf8', content: big, baseSha256: null }],
			modified: [
				{
					path: 'poli-page.json',
					encoding: 'utf8',
					content: '{}',
					baseSha256: 'a'.repeat(64),
				},
			],
			deleted: [{ path: 'old.md', baseSha256: 'b'.repeat(64) }],
		};
		let n = 0;
		const prepare = vi.fn(async (files: { path: string }[]) => prepared(`u${++n}`, files));
		const bodies: PatchFilesBody[] = [];
		const patch = vi.fn(async (b: PatchFilesBody) => {
			bodies.push(b);
			if (b.uploadId === 'u1') throw new ApiError('UPLOAD_NOT_OPEN', 409, 'closed');
			return { syncedAt: 'now', files: [] };
		});

		await patchDraft(prepare, patch, body, async () => 'ok');

		expect(prepare).toHaveBeenCalledTimes(2);
		expect(bodies[1]).toEqual({
			added: [],
			modified: [body.modified[0]],
			deleted: body.deleted,
			uploadId: 'u2',
			files: [{ path: 'docs/big.md', sha256: sha(Buffer.from(big)), baseSha256: null }],
		});
	});

	it.each(['UPLOAD_IN_PROGRESS', 'UPLOAD_FILE_MISSING'])(
		'leaves %s to the caller',
		async (code) => {
			const body: PatchFilesBody = {
				added: [
					{
						path: 'docs/big.md',
						encoding: 'utf8',
						content: 'x'.repeat(INLINE_SYNC_MAX_BYTES),
					},
				],
				modified: [],
				deleted: [],
			};
			const prepare = vi.fn(async (files: { path: string }[]) => prepared('u1', files));
			const patch = async () => {
				throw new ApiError(code, 409, 'refused');
			};
			await expect(patchDraft(prepare, patch, body, async () => 'ok')).rejects.toMatchObject({
				code,
			});
			expect(prepare).toHaveBeenCalledTimes(1);
		}
	);
});

describe('a sync past the inline cap', () => {
	let dir: string;
	let home: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'poli-staged-'));
		home = await mkdtemp(join(tmpdir(), 'poli-staged-home-'));
		await writeFile(join(dir, 'poli-page.json'), '{"project":{"name":"demo"}}');
		await mkdir(join(dir, 'assets', 'images'), { recursive: true });
	});

	afterEach(async () => {
		vi.unstubAllGlobals();
		await rm(dir, { recursive: true, force: true });
		await rm(home, { recursive: true, force: true });
	});

	it('stages the large files and records the bases of what the commit wrote', async () => {
		const photo = Buffer.alloc(4 * 1024 * 1024, 7);
		await writeFile(join(dir, 'assets', 'images', 'photo.png'), photo);
		const draft = createFakeDraft({ 'poli-page.json': '{"project":{"name":"demo"}}' });
		vi.stubGlobal('fetch', draft.fetch);
		const syncer = createProjectSyncer({
			cwd: dir,
			client: createFakeApiClient(draft.api),
			ctx,
			homeDir: home,
		});

		const outcome = await syncer.start();

		expect(outcome.changedPaths).toEqual(['assets/images/photo.png']);
		expect(draft.bodies.at(-1)).toMatchObject({
			added: [],
			files: [{ path: 'assets/images/photo.png', sha256: sha(photo), baseSha256: null }],
		});
		expect(draft.files.get('assets/images/photo.png')!.equals(photo)).toBe(true);
		// The next sync has nothing to send.
		expect((await syncer.sync()).changed).toBe(false);
	});
});

describe('putStagedFile', () => {
	const file = { path: 'a.png', url: 'https://uploads.example/secret', headers: {} };

	it.each([
		[500, true],
		[503, true],
		[429, true],
		[400, false],
	])('HTTP %i is retryable: %s, and the URL is never quoted', async (status, retryable) => {
		const fetchFn = vi.fn(async () => new Response('', { status }));

		const err = await putStagedFile(file, Buffer.from('x'), fetchFn).catch((e) => e);

		expect(err).toMatchObject({ retryable });
		expect(err.message).not.toContain('secret');
	});

	it('a failed request is retryable', async () => {
		const fetchFn = vi.fn(async () => {
			throw new TypeError('fetch failed: https://uploads.example/secret');
		});

		const err = await putStagedFile(file, Buffer.from('x'), fetchFn).catch((e) => e);

		expect(err).toMatchObject({ retryable: true });
		expect(err.message).not.toContain('secret');
	});
});
