import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	forgetBases,
	manifestProjection,
	manifestsEquivalent,
	readBases,
	readPending,
	updateBases,
	writeBases,
} from '../src/draft-bases.js';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const H = (c: string) => c.repeat(64);

describe('draft base store (~/.polipage/draft-bases.json)', () => {
	let root: string;
	let fakeHome: string;
	let folder: string;
	let other: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'poli-bases-'));
		fakeHome = join(root, 'home');
		folder = join(root, 'project');
		other = join(root, 'other');
		await mkdir(folder);
		await mkdir(other);
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const storePath = () => join(fakeHome, '.polipage', 'draft-bases.json');

	it('returns null for an unknown folder', async () => {
		expect(await readBases(folder, P1, fakeHome)).toBeNull();
	});

	it('round-trips by real path', async () => {
		const files = { 'templates/a.html': { server: H('a'), local: H('b') } };
		await writeBases(folder, P1, files, fakeHome);
		const link = join(root, 'link');
		await symlink(folder, link);
		expect(await readBases(link, P1, fakeHome)).toEqual(files);
		expect(await readBases(other, P1, fakeHome)).toBeNull();
	});

	it('ignores another project', async () => {
		await writeBases(folder, P1, { 'a.html': { server: H('a'), local: H('a') } }, fakeHome);
		expect(await readBases(folder, P2, fakeHome)).toBeNull();
		await writeBases(folder, P2, { 'b.html': { server: H('b'), local: H('b') } }, fakeHome);
		expect(await readBases(folder, P1, fakeHome)).toBeNull();
		expect(Object.keys((await readBases(folder, P2, fakeHome))!)).toEqual(['b.html']);
	});

	it('keeps the other folders when one is written', async () => {
		await writeBases(folder, P1, { 'a.html': { server: H('a'), local: H('a') } }, fakeHome);
		await writeBases(other, P2, { 'b.html': { server: H('b'), local: H('b') } }, fakeHome);
		expect(await readBases(folder, P1, fakeHome)).not.toBeNull();
		expect(await readBases(other, P2, fakeHome)).not.toBeNull();
	});

	it('updates and forgets', async () => {
		await writeBases(
			folder,
			P1,
			{
				'a.html': { server: H('a'), local: H('a') },
				'b.html': { server: H('b'), local: H('b') },
			},
			fakeHome
		);
		const updated = await updateBases(
			folder,
			P1,
			{ set: { 'c.html': { server: H('c'), local: H('d') } }, remove: ['a.html'] },
			fakeHome
		);
		expect(updated).toBe(true);
		expect(await readBases(folder, P1, fakeHome)).toEqual({
			'b.html': { server: H('b'), local: H('b') },
			'c.html': { server: H('c'), local: H('d') },
		});

		await forgetBases(folder, undefined, fakeHome);
		expect(await readBases(folder, P1, fakeHome)).toBeNull();
	});

	it('updateBases touches nothing without an entry for the same project', async () => {
		expect(await updateBases(folder, P1, { set: { 'a.html': { server: H('a'), local: H('a') } } }, fakeHome)).toBe(false);
		await expect(stat(storePath())).rejects.toThrow();
		await writeBases(folder, P1, {}, fakeHome);
		expect(await updateBases(folder, P2, { set: { 'a.html': { server: H('a'), local: H('a') } } }, fakeHome)).toBe(false);
		expect(await readBases(folder, P1, fakeHome)).toEqual({});
	});

	it('forgetBases for another project leaves the entry', async () => {
		await writeBases(folder, P1, { 'a.html': { server: H('a'), local: H('a') } }, fakeHome);
		await forgetBases(folder, P2, fakeHome);
		expect(await readBases(folder, P1, fakeHome)).not.toBeNull();
		await forgetBases(folder, P1, fakeHome);
		expect(await readBases(folder, P1, fakeHome)).toBeNull();
	});

	it('writes the file with mode 0600', async () => {
		await writeBases(folder, P1, {}, fakeHome);
		expect((await stat(storePath())).mode & 0o777).toBe(0o600);
	});

	it('tolerates a corrupt file and rewrites it cleanly', async () => {
		await mkdir(join(fakeHome, '.polipage'), { recursive: true });
		await writeFile(storePath(), '{not json');
		expect(await readBases(folder, P1, fakeHome)).toBeNull();
		expect(await updateBases(folder, P1, { set: {} }, fakeHome)).toBe(false);
		await forgetBases(folder, undefined, fakeHome);
		await writeBases(folder, P1, { 'a.html': { server: H('a'), local: H('a') } }, fakeHome);
		expect(JSON.parse(await readFile(storePath(), 'utf-8')).version).toBe(1);
		expect(await readBases(folder, P1, fakeHome)).not.toBeNull();
	});

	it('treats a wrong version, bad hashes or a non-UUID project as absent', async () => {
		const real = await (await import('node:fs/promises')).realpath(folder);
		await mkdir(join(fakeHome, '.polipage'), { recursive: true });
		const write = (doc: unknown) => writeFile(storePath(), JSON.stringify(doc));

		await write({ version: 2, folders: { [real]: { projectId: P1, files: {} } } });
		expect(await readBases(folder, P1, fakeHome)).toBeNull();

		await write({
			version: 1,
			folders: { [real]: { projectId: P1, files: { 'a.html': { server: 1, local: H('a') } } } },
		});
		expect(await readBases(folder, P1, fakeHome)).toBeNull();

		await write({
			version: 1,
			folders: { [real]: { projectId: 'nope', files: {} } },
		});
		expect(await readBases(folder, 'nope', fakeHome)).toBeNull();

		await write({ version: 1, folders: [] });
		expect(await readBases(folder, P1, fakeHome)).toBeNull();
	});

	it('keeps pending conflicts, optional and replaced by path', async () => {
		await writeBases(folder, P1, {}, fakeHome);
		expect(await readPending(folder, P1, fakeHome)).toEqual([]);
		const stored = JSON.parse(await readFile(storePath(), 'utf-8'));
		expect(Object.values(stored.folders)[0]).not.toHaveProperty('pending');

		await writeBases(folder, P1, {}, fakeHome, [
			{ path: 'b.html', remoteSha256: null, localSha256: H('b') },
		]);
		await updateBases(
			folder,
			P1,
			{
				addPending: [
					{ path: 'a.html', remoteSha256: H('a') },
					{ path: 'b.html', remoteSha256: H('c'), localSha256: null },
				],
			},
			fakeHome
		);
		expect(await readPending(folder, P1, fakeHome)).toEqual([
			{ path: 'a.html', remoteSha256: H('a') },
			{ path: 'b.html', remoteSha256: H('c'), localSha256: null },
		]);

		await updateBases(folder, P1, { removePending: ['a.html'] }, fakeHome);
		expect((await readPending(folder, P1, fakeHome))!.map((p) => p.path)).toEqual(['b.html']);
		expect(await readPending(folder, P2, fakeHome)).toBeNull();
	});

	it('treats a malformed pending list as an absent entry', async () => {
		const real = await (await import('node:fs/promises')).realpath(folder);
		await mkdir(join(fakeHome, '.polipage'), { recursive: true });
		const malformed = [{}, [{ path: 'a.html', remoteSha256: 'x' }], [{ remoteSha256: null }]];
		for (const pending of malformed) {
			const entry = { projectId: P1, files: {}, pending };
			await writeFile(storePath(), JSON.stringify({ version: 1, folders: { [real]: entry } }));
			expect(await readBases(folder, P1, fakeHome)).toBeNull();
			expect(await readPending(folder, P1, fakeHome)).toBeNull();
		}
	});

	it('keeps path keys such as __proto__ as plain data', async () => {
		await writeBases(folder, P1, { ['__proto__']: { server: H('a'), local: H('a') } }, fakeHome);
		const bases = (await readBases(folder, P1, fakeHome))!;
		expect(Object.keys(bases)).toEqual(['__proto__']);
		expect(({} as Record<string, unknown>).server).toBeUndefined();
	});
});

const tabbed = `{
\t"project": { "name": "Invoices" },
\t"engine": { "paginationOptions": { "orphanThreshold": 2 } },
\t"fonts": [{ "family": "Inter", "src": "assets/fonts/inter.woff2", "weight": 400, "style": "normal" }],
\t"templates": [{ "name": "invoice", "template": "invoice.html", "mock": "invoice.json" }]
}`;

describe('manifest comparison', () => {
	it('manifests equal by projection ignore cloud and formatting', () => {
		const local = JSON.stringify(
			{
				project: { name: 'Invoices', description: 'x' },
				engine: { imageSizeWarningThreshold: 5, paginationOptions: { orphanThreshold: 2 } },
				cloud: { orgSlug: 'o', projectId: P1 },
				fonts: [{ family: 'Inter', src: 'assets/fonts/inter.woff2', weight: 400 }],
				templates: [{ mock: 'invoice.json', template: 'invoice.html', name: 'invoice' }],
				custom: true,
			},
			null,
			2
		);
		expect(manifestsEquivalent(local, tabbed)).toBe(true);
	});

	it('is false for a changed name or template', () => {
		expect(manifestsEquivalent(tabbed, tabbed.replace('Invoices', 'Bills'))).toBe(false);
		expect(manifestsEquivalent(tabbed, tabbed.replace('invoice.html', 'other.html'))).toBe(false);
		expect(manifestsEquivalent(tabbed, tabbed.replace('"mock": "invoice.json"', '"mock": "m.json", "format": "A4"'))).toBe(false);
	});

	it('is false for invalid JSON on either side', () => {
		expect(manifestsEquivalent('{nope', tabbed)).toBe(false);
		expect(manifestsEquivalent(tabbed, '')).toBe(false);
		expect(manifestsEquivalent('{nope', '{nope')).toBe(false);
	});

	it('array order is significant', () => {
		const a = JSON.stringify({ project: { name: 'n' }, templates: [{ name: 'a', template: 'a.html' }, { name: 'b', template: 'b.html' }] });
		const b = JSON.stringify({ project: { name: 'n' }, templates: [{ name: 'b', template: 'b.html' }, { name: 'a', template: 'a.html' }] });
		expect(manifestsEquivalent(a, b)).toBe(false);
	});

	it('an absent fonts stays distinct from an empty one', () => {
		const none = JSON.stringify({ project: { name: 'n' } });
		const empty = JSON.stringify({ project: { name: 'n' }, fonts: [] });
		expect(manifestsEquivalent(none, empty)).toBe(false);
		expect(manifestProjection(JSON.parse(none))).not.toHaveProperty('fonts');
	});

	it('an engine with no known key counts as absent', () => {
		const a = JSON.stringify({ project: { name: 'n' }, engine: { imageSizeWarningThreshold: 1 } });
		const b = JSON.stringify({ project: { name: 'n' }, engine: { paginationOptions: {} } });
		const c = JSON.stringify({ project: { name: 'n' } });
		expect(manifestsEquivalent(a, c)).toBe(true);
		expect(manifestsEquivalent(b, c)).toBe(true);
	});

	it('keeps both pagination options', () => {
		expect(
			manifestProjection({
				project: { name: 'n' },
				engine: { paginationOptions: { orphanThreshold: 1, cssRenderingPrecision: 2, other: 3 } },
			})
		).toEqual({
			project: { name: 'n' },
			engine: { paginationOptions: { orphanThreshold: 1, cssRenderingPrecision: 2 } },
		});
	});
});
