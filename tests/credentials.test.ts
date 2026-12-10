import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	readCredentials,
	saveSession,
	clearCredentials,
	forgetSession,
	getSessionToken,
	hasStoredSession,
	KeychainReadError,
	NO_KEYCHAIN_WARNING,
	storedSessionToken,
	warnNoKeychainAtLogin,
} from '../src/credentials.js';
import {
	CREDENTIALS_DIR,
	CREDENTIALS_FILENAME,
	NO_KEYCHAIN_WARNING_FILENAME,
} from '../src/constants.js';
import { ExitCode } from '../src/exit-codes.js';
import {
	KEYCHAIN_SERVICE,
	KEYCHAIN_TIMEOUT_MS,
	KeychainTimeoutError,
	keychainUnresponsive,
	osKeychain,
} from '../src/keychain.js';
import { fakeKeyring } from './helpers/fake-keyring.js';
import { readOnlyDirBlocksUnlink } from './helpers/dir-permissions.js';

const ORIGIN = 'https://api.poli.page';
const DEVELOP = 'https://api-develop.poli.page';
const LOGIN = { origin: ORIGIN, email: 'xavier@test.com', session: 'test-session-token' };

describe('credentials', () => {
	let fakeHome: string;
	let errors: string[];

	const credentialsPath = () => join(fakeHome, CREDENTIALS_DIR, CREDENTIALS_FILENAME);
	const readFileJson = async () => JSON.parse(await readFile(credentialsPath(), 'utf-8'));
	const writeFileJson = async (content: unknown) => {
		await mkdir(join(fakeHome, CREDENTIALS_DIR), { recursive: true, mode: 0o700 });
		await writeFile(credentialsPath(), JSON.stringify(content, null, '\t') + '\n', {
			mode: 0o600,
		});
	};
	const warnings = () => errors.filter((line) => line === NO_KEYCHAIN_WARNING);
	/** Lets the hanging keychain call that is under way run out of time. */
	const giveUpHangingCall = async () => {
		await vi.waitFor(() => expect(fakeKeyring.hanging).toBeGreaterThan(0));
		await vi.advanceTimersByTimeAsync(KEYCHAIN_TIMEOUT_MS);
	};

	/** A file written by a CLI before the keychain (version 1). */
	const V1_FILE = {
		apiUrl: DEVELOP,
		origin: DEVELOP,
		session: 'v1-token',
		user: { id: 'user_1', name: 'Xavier', email: 'xavier@test.com' },
		orgs: { 'acme-corp': { testKey: 'pp_test_abc123', liveKey: 'pp_live_xyz789' } },
	};

	beforeEach(async () => {
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-creds-'));
		errors = [];
		vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			errors.push(args.map(String).join(' '));
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		await rm(fakeHome, { recursive: true, force: true });
	});

	describe('saveSession (poli login)', () => {
		it('writes the token to the keychain entry of the origin and a version 2 file without it', async () => {
			expect(await saveSession({ ...LOGIN, apiUrl: ORIGIN }, fakeHome)).toBe('keychain');

			expect(fakeKeyring.get(KEYCHAIN_SERVICE, ORIGIN)).toBe('test-session-token');
			const file = await readFileJson();
			expect(file).toEqual({
				version: 2,
				origin: ORIGIN,
				apiUrl: ORIGIN,
				email: 'xavier@test.com',
				tokenStore: 'keychain',
			});
			expect(JSON.stringify(file)).not.toContain('test-session-token');
			expect(errors).toEqual([]);
		});

		it('keeps the token in the file with tokenStore "file" when the keychain is refused, leaving the warning to the login command', async () => {
			fakeKeyring.available = false;

			expect(await saveSession(LOGIN, fakeHome)).toBe('file');

			expect(await readFileJson()).toEqual({
				version: 2,
				origin: ORIGIN,
				email: 'xavier@test.com',
				tokenStore: 'file',
				session: 'test-session-token',
			});
			// `poli login` prints it once its spinner is done.
			expect(errors).toEqual([]);
		});

		it('keeps the token in the file when the keychain gives back another value', async () => {
			fakeKeyring.readBackOverride = 'something-else';

			expect(await saveSession(LOGIN, fakeHome)).toBe('file');
			expect((await readFileJson()).session).toBe('test-session-token');
		});

		it('falls back to the file when the keychain does not answer in time', async () => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			fakeKeyring.hang = true;

			const saved = saveSession(LOGIN, fakeHome);
			await giveUpHangingCall();

			expect(await saved).toBe('file');
			expect((await readFileJson()).session).toBe('test-session-token');
		});

		it('warns at every login, even one made the same day as the last warning', async () => {
			await warnNoKeychainAtLogin(fakeHome);
			await warnNoKeychainAtLogin(fakeHome);
			expect(warnings()).toHaveLength(2);
		});

		it('deletes the previous origin entry on a login to another origin', async () => {
			await saveSession({ ...LOGIN, origin: DEVELOP, session: 'develop-token' }, fakeHome);
			await saveSession(LOGIN, fakeHome);

			expect(fakeKeyring.get(KEYCHAIN_SERVICE, DEVELOP)).toBeUndefined();
			expect(fakeKeyring.get(KEYCHAIN_SERVICE, ORIGIN)).toBe('test-session-token');
		});

		it('replaces the token of the same origin', async () => {
			await saveSession({ ...LOGIN, session: 'old' }, fakeHome);
			await saveSession({ ...LOGIN, session: 'new' }, fakeHome);
			expect(fakeKeyring.get(KEYCHAIN_SERVICE, ORIGIN)).toBe('new');
			expect(await getSessionToken(fakeHome, ORIGIN)).toBe('new');
		});

		describe('permissions', () => {
			let previousUmask: number;

			beforeEach(() => {
				previousUmask = process.umask(0o000);
			});

			afterEach(() => {
				process.umask(previousUmask);
			});

			it('writes the file as 0600 in a 0700 directory regardless of umask', async () => {
				await saveSession(LOGIN, fakeHome);
				const dir = join(fakeHome, CREDENTIALS_DIR);
				expect((await stat(dir)).mode & 0o777).toBe(0o700);
				expect((await stat(credentialsPath())).mode & 0o777).toBe(0o600);
			});

			it('tightens an existing directory and file', async () => {
				const dir = join(fakeHome, CREDENTIALS_DIR);
				await mkdir(dir, { mode: 0o755 });
				await writeFile(credentialsPath(), '{}\n', { mode: 0o644 });
				await saveSession(LOGIN, fakeHome);
				expect((await stat(dir)).mode & 0o777).toBe(0o700);
				expect((await stat(credentialsPath())).mode & 0o777).toBe(0o600);
			});
		});
	});

	describe('a keychain that does not answer (a locked store waiting on an unlock prompt)', () => {
		beforeEach(() => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		});

		it('gives up a call after the timeout, aborting the signal it gave the library', async () => {
			fakeKeyring.hang = true;
			const read = osKeychain.get(ORIGIN).catch((e: unknown) => e);
			await giveUpHangingCall();

			const error = await read;
			expect(error).toBeInstanceOf(KeychainTimeoutError);
			expect((error as Error).message).toMatch(/did not answer within 5 s/);
			expect(fakeKeyring.signals).toHaveLength(1);
			expect(fakeKeyring.signals[0]?.aborted).toBe(true);
			expect(keychainUnresponsive()).toBe(true);
		});

		it('refuses every later call at once, without opening the store again', async () => {
			fakeKeyring.hang = true;
			const read = osKeychain.get(ORIGIN).catch(() => undefined);
			await giveUpHangingCall();
			await read;
			fakeKeyring.hang = false;
			fakeKeyring.created = [];

			await expect(osKeychain.set(ORIGIN, 't')).rejects.toBeInstanceOf(KeychainTimeoutError);
			await expect(osKeychain.delete(ORIGIN)).rejects.toBeInstanceOf(KeychainTimeoutError);
			expect(fakeKeyring.created).toEqual([]);
		});

		it('passes a signal that stays unaborted to a call that answers in time', async () => {
			await osKeychain.set(ORIGIN, 't');
			expect(await osKeychain.get(ORIGIN)).toBe('t');
			expect(fakeKeyring.signals).toHaveLength(2);
			expect(fakeKeyring.signals.every((signal) => signal && !signal.aborted)).toBe(true);
			expect(keychainUnresponsive()).toBe(false);
		});

		it('reports a session it cannot read in time like a locked keychain: exit 4', async () => {
			await saveSession(LOGIN, fakeHome);
			fakeKeyring.hang = true;

			const read = getSessionToken(fakeHome, ORIGIN).catch((e: unknown) => e);
			await giveUpHangingCall();

			const error = await read;
			expect(error).toBeInstanceOf(KeychainReadError);
			expect(error).toMatchObject({ exitCode: ExitCode.NOT_AUTHENTICATED });
			expect((error as Error).message).toMatch(
				/OS keychain \(the OS keychain did not answer/
			);
		});

		it('leaves a token kept in the file where it is when the keychain does not answer the move', async () => {
			await writeFileJson(V1_FILE);
			const before = await readFile(credentialsPath(), 'utf-8');
			fakeKeyring.hang = true;

			const read = getSessionToken(fakeHome, DEVELOP);
			await giveUpHangingCall();

			expect(await read).toBe('v1-token');
			expect(await readFile(credentialsPath(), 'utf-8')).toBe(before);
			expect(warnings()).toHaveLength(1);
		});
	});

	describe('the keychain entry shared with the editor', () => {
		const platform = process.platform;

		afterEach(() => {
			Object.defineProperty(process, 'platform', { value: platform });
		});

		it.each(['darwin', 'linux'] as const)(
			'on %s: service "poli-page", account = the origin, Linux pinned to the Secret Service',
			async (os) => {
				Object.defineProperty(process, 'platform', { value: os });
				await saveSession(LOGIN, fakeHome);
				expect(fakeKeyring.created[0]).toEqual({
					target: undefined,
					service: 'poli-page',
					username: ORIGIN,
					options: { linux: { store: 'secret-service' } },
				});
			}
		);

		it('on win32: target "poli-page:<origin>", user name = the origin', async () => {
			Object.defineProperty(process, 'platform', { value: 'win32' });
			await saveSession(LOGIN, fakeHome);
			expect(fakeKeyring.created[0]).toMatchObject({
				target: `poli-page:${ORIGIN}`,
				service: 'poli-page',
				username: ORIGIN,
			});
		});
	});

	describe('readCredentials', () => {
		it('returns null without a file', async () => {
			expect(await readCredentials(fakeHome)).toBeNull();
		});

		it('returns null for a file it cannot read', async () => {
			await writeFileJson({ version: 3, origin: ORIGIN });
			expect(await readCredentials(fakeHome)).toBeNull();
		});

		it('reads a version 1 file as the default origin when it has none', async () => {
			await writeFileJson({ session: 't', user: { email: 'a@b.c' }, orgs: {} });
			expect(await readCredentials(fakeHome)).toEqual({
				origin: ORIGIN,
				email: 'a@b.c',
				tokenStore: undefined,
				session: 't',
			});
		});

		it('never reads the keychain', async () => {
			await saveSession(LOGIN, fakeHome);
			fakeKeyring.available = false;
			fakeKeyring.created = [];
			const credentials = await readCredentials(fakeHome);
			expect(credentials).toEqual({
				origin: ORIGIN,
				email: 'xavier@test.com',
				tokenStore: 'keychain',
			});
			expect(fakeKeyring.created).toEqual([]);
		});
	});

	describe('hasStoredSession', () => {
		it('is true for a keychain entry and for a token kept in the file', async () => {
			await saveSession(LOGIN, fakeHome);
			expect(await hasStoredSession(await readCredentials(fakeHome))).toBe(true);

			fakeKeyring.available = false;
			await saveSession(LOGIN, fakeHome);
			expect(await hasStoredSession(await readCredentials(fakeHome))).toBe(true);
		});

		it('is false without a file', async () => {
			expect(await hasStoredSession(null)).toBe(false);
		});

		it('reads the file only: an entry deleted behind it still counts, the token read says null', async () => {
			await saveSession(LOGIN, fakeHome);
			await forgetSession(ORIGIN, 'test-session-token', fakeHome);
			expect(await hasStoredSession(await readCredentials(fakeHome))).toBe(true);
			// No keychain call: a hanging store would not answer.
			fakeKeyring.hang = true;
			expect(await hasStoredSession(await readCredentials(fakeHome))).toBe(true);
			expect(fakeKeyring.hanging).toBe(0);
			fakeKeyring.hang = false;
			expect(
				await storedSessionToken(await readCredentials(fakeHome), fakeHome, ORIGIN)
			).toBe(null);
		});

		it('is true when the keychain cannot be read: the file says the entry is there', async () => {
			await saveSession(LOGIN, fakeHome);
			fakeKeyring.available = false;
			expect(await hasStoredSession(await readCredentials(fakeHome))).toBe(true);
		});
	});

	describe('getSessionToken', () => {
		it('reads the token from the keychain entry of the origin', async () => {
			await saveSession(LOGIN, fakeHome);
			expect(await getSessionToken(fakeHome, ORIGIN)).toBe('test-session-token');
		});

		it('throws when not logged in', async () => {
			await expect(getSessionToken(fakeHome, ORIGIN)).rejects.toThrow(/Not logged in/);
		});

		it('throws "Not logged in" when the entry is gone (a logout from the editor)', async () => {
			await saveSession(LOGIN, fakeHome);
			fakeKeyring.entries.clear();
			await expect(getSessionToken(fakeHome, ORIGIN)).rejects.toThrow(/Not logged in/);
		});

		it('exits 4 with the reason when the keychain refuses to give the token', async () => {
			await saveSession(LOGIN, fakeHome);
			fakeKeyring.available = false;
			const error = await getSessionToken(fakeHome, ORIGIN).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(KeychainReadError);
			expect(error).toMatchObject({ exitCode: ExitCode.NOT_AUTHENTICATED });
			expect((error as Error).message).toMatch(/OS keychain/);
		});

		it('reads a token kept in the file when no keychain is available, warning once a day', async () => {
			fakeKeyring.available = false;
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(new Date(2026, 11, 9, 10));
			await saveSession(LOGIN, fakeHome);
			await warnNoKeychainAtLogin(fakeHome);
			errors.length = 0;

			expect(await getSessionToken(fakeHome, ORIGIN)).toBe('test-session-token');
			expect(await getSessionToken(fakeHome, ORIGIN)).toBe('test-session-token');
			expect(warnings()).toHaveLength(0);

			vi.setSystemTime(new Date(2026, 11, 10, 9));
			await getSessionToken(fakeHome, ORIGIN);
			await getSessionToken(fakeHome, ORIGIN);
			expect(warnings()).toHaveLength(1);
			expect(
				(
					await readFile(
						join(fakeHome, CREDENTIALS_DIR, NO_KEYCHAIN_WARNING_FILENAME),
						'utf-8'
					)
				).trim()
			).toBe('2026-12-10');
		});
	});

	describe('moving an older file to the keychain', () => {
		it('moves a version 1 token to the keychain and rewrites the file without the secrets', async () => {
			await writeFileJson(V1_FILE);

			expect(await getSessionToken(fakeHome, DEVELOP)).toBe('v1-token');

			expect(fakeKeyring.get(KEYCHAIN_SERVICE, DEVELOP)).toBe('v1-token');
			const file = await readFileJson();
			expect(file).toEqual({
				version: 2,
				origin: DEVELOP,
				apiUrl: DEVELOP,
				email: 'xavier@test.com',
				tokenStore: 'keychain',
			});
			// `session`, `user` and `orgs` (and its keys) are gone.
			expect(JSON.stringify(file)).not.toMatch(/v1-token|pp_test|pp_live|user_1/);
			expect((await stat(credentialsPath())).mode & 0o777).toBe(0o600);
			expect(errors).toEqual([]);
		});

		it('leaves the file as it was, with the warning, when the read-back fails', async () => {
			await writeFileJson(V1_FILE);
			const before = await readFile(credentialsPath(), 'utf-8');
			fakeKeyring.readBackOverride = null;

			expect(await getSessionToken(fakeHome, DEVELOP)).toBe('v1-token');

			expect(await readFile(credentialsPath(), 'utf-8')).toBe(before);
			expect(warnings()).toHaveLength(1);
		});

		it('leaves the file as it was, with the warning, when the keychain refuses the write', async () => {
			await writeFileJson(V1_FILE);
			const before = await readFile(credentialsPath(), 'utf-8');
			fakeKeyring.refuseWrites = true;

			expect(await getSessionToken(fakeHome, DEVELOP)).toBe('v1-token');

			expect(await readFile(credentialsPath(), 'utf-8')).toBe(before);
			expect(warnings()).toHaveLength(1);
		});

		it('moves a token kept in the file once a keychain is available', async () => {
			fakeKeyring.available = false;
			await saveSession(LOGIN, fakeHome);
			fakeKeyring.available = true;

			expect(await getSessionToken(fakeHome, ORIGIN)).toBe('test-session-token');

			expect(fakeKeyring.get(KEYCHAIN_SERVICE, ORIGIN)).toBe('test-session-token');
			expect(await readFileJson()).toEqual({
				version: 2,
				origin: ORIGIN,
				email: 'xavier@test.com',
				tokenStore: 'keychain',
			});
		});

		it('drops a token left in a file that keeps it in the keychain, and reads the keychain', async () => {
			await saveSession({ ...LOGIN, apiUrl: ORIGIN }, fakeHome);
			await writeFileJson({ ...(await readFileJson()), session: 'stale-token' });

			expect(await getSessionToken(fakeHome, ORIGIN)).toBe('test-session-token');

			expect(await readFileJson()).toEqual({
				version: 2,
				origin: ORIGIN,
				apiUrl: ORIGIN,
				email: 'xavier@test.com',
				tokenStore: 'keychain',
			});
		});

		it('drops a token left in a keychain file even when the keychain cannot be read', async () => {
			await saveSession(LOGIN, fakeHome);
			await writeFileJson({ ...(await readFileJson()), session: 'stale-token' });
			fakeKeyring.available = false;

			await expect(getSessionToken(fakeHome, ORIGIN)).rejects.toBeInstanceOf(
				KeychainReadError
			);
			expect((await readFileJson()).session).toBeUndefined();
		});

		it('refuses the session of another origin before reading or moving it', async () => {
			await writeFileJson(V1_FILE);
			await expect(getSessionToken(fakeHome, ORIGIN)).rejects.toMatchObject({
				exitCode: ExitCode.NOT_AUTHENTICATED,
			});
			expect(fakeKeyring.created).toEqual([]);
			expect((await readFileJson()).session).toBe('v1-token');
		});
	});

	describe('forgetSession (the API ended the session)', () => {
		it('deletes the keychain entry and keeps origin, apiUrl and email', async () => {
			await saveSession({ ...LOGIN, apiUrl: ORIGIN }, fakeHome);
			await forgetSession(ORIGIN, 'test-session-token', fakeHome);

			expect(fakeKeyring.get(KEYCHAIN_SERVICE, ORIGIN)).toBeUndefined();
			expect(await readFileJson()).toEqual({
				version: 2,
				origin: ORIGIN,
				apiUrl: ORIGIN,
				email: 'xavier@test.com',
				tokenStore: 'keychain',
			});
			await expect(getSessionToken(fakeHome, ORIGIN)).rejects.toThrow(/Not logged in/);
		});

		it('deletes the session field of a file store and keeps the rest', async () => {
			fakeKeyring.available = false;
			await saveSession({ ...LOGIN, apiUrl: ORIGIN }, fakeHome);
			await forgetSession(ORIGIN, 'test-session-token', fakeHome);

			expect(await readFileJson()).toEqual({
				version: 2,
				origin: ORIGIN,
				apiUrl: ORIGIN,
				email: 'xavier@test.com',
				tokenStore: 'file',
			});
			expect(await hasStoredSession(await readCredentials(fakeHome))).toBe(false);
		});

		it('keeps a newer session than the one the API refused', async () => {
			await saveSession({ ...LOGIN, session: 'newer' }, fakeHome);
			await forgetSession(ORIGIN, 'test-session-token', fakeHome);
			expect(fakeKeyring.get(KEYCHAIN_SERVICE, ORIGIN)).toBe('newer');
		});

		it("keeps another origin's session", async () => {
			await saveSession(LOGIN, fakeHome);
			await forgetSession(DEVELOP, 'test-session-token', fakeHome);
			expect(fakeKeyring.get(KEYCHAIN_SERVICE, ORIGIN)).toBe('test-session-token');
		});
	});

	describe('clearCredentials (poli logout)', () => {
		it('deletes the keychain entry and the file, and gives back the token', async () => {
			await saveSession(LOGIN, fakeHome);
			const cleared = await clearCredentials(await readCredentials(fakeHome), fakeHome);

			expect(cleared).toEqual({ origin: ORIGIN, session: 'test-session-token' });
			expect(fakeKeyring.get(KEYCHAIN_SERVICE, ORIGIN)).toBeUndefined();
			expect(await readCredentials(fakeHome)).toBeNull();
		});

		it('gives back a token kept in the file without a keychain', async () => {
			fakeKeyring.available = false;
			await saveSession(LOGIN, fakeHome);
			const cleared = await clearCredentials(await readCredentials(fakeHome), fakeHome);
			expect(cleared).toEqual({ origin: ORIGIN, session: 'test-session-token' });
			expect(await readCredentials(fakeHome)).toBeNull();
		});

		it('reports an entry it cannot delete, and still deletes the file', async () => {
			await saveSession(LOGIN, fakeHome);
			fakeKeyring.refuseDeletes = true;
			const cleared = await clearCredentials(await readCredentials(fakeHome), fakeHome);
			expect(cleared.session).toBe('test-session-token');
			expect(cleared.keychainError).toMatch(/Platform failure/);
			expect(await readCredentials(fakeHome)).toBeNull();
		});

		it('does not throw without a file', async () => {
			await expect(clearCredentials(null, fakeHome)).resolves.toEqual({});
		});

		it.skipIf(!readOnlyDirBlocksUnlink)('reports a file it cannot delete', async () => {
			await saveSession(LOGIN, fakeHome);
			const dir = join(fakeHome, CREDENTIALS_DIR);
			await chmod(dir, 0o500);
			try {
				const cleared = await clearCredentials(await readCredentials(fakeHome), fakeHome);
				expect(cleared.fileError).toMatch(/EACCES/);
			} finally {
				await chmod(dir, 0o700);
			}
			expect(await readCredentials(fakeHome)).not.toBeNull();
		});
	});
});
