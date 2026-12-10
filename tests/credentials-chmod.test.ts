import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getSessionToken, saveSession, writePrivateFile } from '../src/credentials.js';
import { fakeKeyring } from './helpers/fake-keyring.js';
import { CREDENTIALS_DIR, CREDENTIALS_FILENAME } from '../src/constants.js';

vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs/promises')>();
	return { ...actual, chmod: vi.fn(actual.chmod), rename: vi.fn(actual.rename) };
});

describe('saveSession when the file cannot be tightened', () => {
	let fakeHome: string;

	beforeEach(async () => {
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-test-'));
	});

	afterEach(async () => {
		vi.mocked(fsPromises.chmod).mockReset();
		vi.mocked(fsPromises.rename).mockReset();
		await rm(fakeHome, { recursive: true, force: true });
	});

	it('should not write the secrets into a file it could not tighten', async () => {
		// No keychain: the token goes into the file.
		fakeKeyring.available = false;
		const dir = join(fakeHome, CREDENTIALS_DIR);
		const path = join(dir, CREDENTIALS_FILENAME);
		await mkdir(dir, { mode: 0o700 });
		await writeFile(path, '{}\n', { mode: 0o644 });
		const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
		vi.mocked(fsPromises.chmod).mockImplementation(async (target, mode) => {
			if (target !== dir) {
				throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
			}
			await actual.chmod(target, mode);
		});

		await expect(
			saveSession(
				{
					origin: 'https://api.poli.page',
					email: 'xavier@test.com',
					session: 'test-session-token',
				},
				fakeHome
			)
		).rejects.toThrow(/EPERM/);
		expect(await readFile(path, 'utf-8')).toBe('{}\n');
		expect(await readdir(dir)).toEqual([CREDENTIALS_FILENAME]);
	});
});

describe('writePrivateFile', () => {
	let fakeHome: string;

	beforeEach(async () => {
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-test-'));
	});

	afterEach(async () => {
		vi.mocked(fsPromises.chmod).mockReset();
		vi.mocked(fsPromises.rename).mockReset();
		await rm(fakeHome, { recursive: true, force: true });
	});

	it('replaces the file whole with a rename from the same folder, never writing into it', async () => {
		const dir = join(fakeHome, CREDENTIALS_DIR);
		const path = join(dir, 'store.json');
		await writePrivateFile('store.json', 'old\n', fakeHome);
		vi.mocked(fsPromises.rename).mockClear();

		await writePrivateFile('store.json', 'new\n', fakeHome);

		const calls = vi.mocked(fsPromises.rename).mock.calls;
		expect(calls).toHaveLength(1);
		const [from, to] = calls[0]!.map(String);
		expect(to).toBe(path);
		expect(from).not.toBe(path);
		expect(dirname(from)).toBe(dir);
		expect(await readFile(path, 'utf-8')).toBe('new\n');
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect(await readdir(dir)).toEqual(['store.json']);
	});

	it('leaves the previous file whole, and no temporary file, when the write fails', async () => {
		const dir = join(fakeHome, CREDENTIALS_DIR);
		const path = join(dir, 'store.json');
		await writePrivateFile('store.json', 'old\n', fakeHome);
		vi.mocked(fsPromises.rename).mockRejectedValueOnce(
			Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
		);

		await expect(writePrivateFile('store.json', 'new\n', fakeHome)).rejects.toThrow(/EIO/);
		expect(await readFile(path, 'utf-8')).toBe('old\n');
		expect(await readdir(dir)).toEqual(['store.json']);
	});
});

describe('moving a token kept in the file to the keychain, when the rewrite fails', () => {
	let fakeHome: string;
	const V1_FILE =
		JSON.stringify({
			origin: 'https://api.poli.page',
			session: 'v1-token',
			user: { email: 'xavier@test.com' },
		}) + '\n';

	beforeEach(async () => {
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-test-'));
		await mkdir(join(fakeHome, CREDENTIALS_DIR), { mode: 0o700 });
		await writeFile(join(fakeHome, CREDENTIALS_DIR, CREDENTIALS_FILENAME), V1_FILE, {
			mode: 0o600,
		});
	});

	afterEach(async () => {
		vi.mocked(fsPromises.rename).mockReset();
		await rm(fakeHome, { recursive: true, force: true });
	});

	it('gives the token, leaves the file as it was, and moves it on the next run', async () => {
		const path = join(fakeHome, CREDENTIALS_DIR, CREDENTIALS_FILENAME);
		vi.mocked(fsPromises.rename).mockRejectedValueOnce(
			Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })
		);

		expect(await getSessionToken(fakeHome, 'https://api.poli.page')).toBe('v1-token');
		expect(fakeKeyring.get('poli-page', 'https://api.poli.page')).toBe('v1-token');
		expect(await readFile(path, 'utf-8')).toBe(V1_FILE);

		expect(await getSessionToken(fakeHome, 'https://api.poli.page')).toBe('v1-token');
		expect(JSON.parse(await readFile(path, 'utf-8'))).toEqual({
			version: 2,
			origin: 'https://api.poli.page',
			email: 'xavier@test.com',
			tokenStore: 'keychain',
		});
	});
});
