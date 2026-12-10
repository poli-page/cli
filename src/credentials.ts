import { randomBytes } from 'node:crypto';
import { readFile, mkdir, chmod, open, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
	CREDENTIALS_DIR,
	CREDENTIALS_FILENAME,
	NO_KEYCHAIN_WARNING_FILENAME,
} from './constants.js';
import { apiOrigin, DEFAULT_API_URL } from './api-origin.js';
import { ExitCode } from './exit-codes.js';
import { osKeychain } from './keychain.js';

export interface UserInfo {
	id: string;
	name: string;
	email: string;
}

/** Where the session token is kept (cli-spec §2, Credential storage). */
export type TokenStore = 'keychain' | 'file';

/**
 * `~/.polipage/credentials`, version 2, shared with the desktop editor. It
 * holds no secret, except `session` when no OS keychain could take it.
 */
export interface CredentialsFileV2 {
	version: 2;
	/** The API origin that issued the session; the keychain entry is this origin's. */
	origin: string;
	/** Stored only when the user chose it (cli-spec §2, `poli login` step 5). */
	apiUrl?: string;
	/** Display only. */
	email: string;
	tokenStore: TokenStore;
	/** Only when `tokenStore` is `file`. */
	session?: string;
}

/**
 * The credentials file as read, whatever its version. `tokenStore` is
 * `undefined` for a file written before version 2, which keeps its token as
 * `session`: it is moved to the keychain on first use ({@link getSessionToken}).
 */
export interface StoredCredentials {
	origin: string;
	apiUrl?: string;
	email: string;
	tokenStore: TokenStore | undefined;
	session?: string;
	/**
	 * A version 2 file with `tokenStore: "keychain"` that still holds a
	 * `session`: the token is not used, and the file is rewritten without it
	 * on the next read of the session ({@link resolveSessionToken}).
	 */
	staleSession?: true;
}

export const NO_KEYCHAIN_WARNING =
	'No OS keychain is available: your session token is stored in ~/.polipage/credentials (readable by your user only).';

const NOT_LOGGED_IN = 'Not logged in. Run "poli login" first.';

function getCredentialsPath(homeDir?: string): string {
	return join(getCredentialsDir(homeDir), CREDENTIALS_FILENAME);
}

export function getCredentialsDir(homeDir?: string): string {
	const home = homeDir ?? homedir();
	return join(home, CREDENTIALS_DIR);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);
const optionalString = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** A file this CLI cannot read is treated as no file: `poli login` writes a new one. */
function parseCredentials(raw: unknown): StoredCredentials | null {
	if (!isRecord(raw)) return null;
	const apiUrl = optionalString(raw.apiUrl);
	const session = optionalString(raw.session) || undefined;
	if (raw.version === 2) {
		if (
			typeof raw.origin !== 'string' ||
			(raw.tokenStore !== 'keychain' && raw.tokenStore !== 'file')
		) {
			return null;
		}
		return {
			origin: raw.origin,
			...(apiUrl !== undefined ? { apiUrl } : {}),
			email: optionalString(raw.email) ?? '',
			tokenStore: raw.tokenStore,
			...(raw.tokenStore === 'file' && session ? { session } : {}),
			...(raw.tokenStore === 'keychain' && raw.session !== undefined
				? { staleSession: true as const }
				: {}),
		};
	}
	if (raw.version !== undefined) return null;
	// Before version 2: `{ apiUrl?, origin?, session, user, orgs }`. A file
	// without `origin` was issued by the default API (cli-spec §1.3).
	const user = isRecord(raw.user) ? raw.user : {};
	return {
		origin: optionalString(raw.origin) ?? DEFAULT_API_URL,
		...(apiUrl !== undefined ? { apiUrl } : {}),
		email: optionalString(user.email) ?? '',
		tokenStore: undefined,
		...(session ? { session } : {}),
	};
}

/** The credentials file, without reading the keychain. `null` when there is none. */
export async function readCredentials(homeDir?: string): Promise<StoredCredentials | null> {
	let content: string;
	try {
		content = await readFile(getCredentialsPath(homeDir), 'utf-8');
	} catch {
		return null;
	}
	try {
		return parseCredentials(JSON.parse(content));
	} catch {
		return null;
	}
}

/** The file says a session is stored: in the keychain, or in the file itself. */
function fileNamesSession(credentials: StoredCredentials | null): credentials is StoredCredentials {
	return credentials !== null && (credentials.tokenStore === 'keychain' || !!credentials.session);
}

/**
 * A session is stored: the file's `session`, or the keychain entry the file
 * names. A file whose entry is gone (deleted by a logout from the editor, or
 * after the API ended the session) is no session. A keychain that cannot be
 * read counts as one, since the file says it is there. Reads the keychain,
 * not the token's origin: use {@link storedSessionToken} for the token.
 */
export async function hasStoredSession(credentials: StoredCredentials | null): Promise<boolean> {
	if (!fileNamesSession(credentials)) return false;
	if (credentials.tokenStore !== 'keychain') return true;
	try {
		return (await osKeychain.get(credentials.origin)) !== null;
	} catch {
		return true;
	}
}

async function writeCredentialsFile(file: CredentialsFileV2, homeDir?: string): Promise<void> {
	const ordered: CredentialsFileV2 = {
		version: 2,
		origin: file.origin,
		...(file.apiUrl !== undefined ? { apiUrl: file.apiUrl } : {}),
		email: file.email,
		tokenStore: file.tokenStore,
		...(file.tokenStore === 'file' && file.session ? { session: file.session } : {}),
	};
	await writePrivateFile(
		CREDENTIALS_FILENAME,
		JSON.stringify(ordered, null, '\t') + '\n',
		homeDir
	);
}

/**
 * Writes `~/.polipage/<filename>` readable by the user only (dir 0700, file
 * 0600), atomically: the content goes into a new file of the same folder,
 * which then replaces the old one with a rename. A reader sees the old file
 * or the new one, never a part, and a failed write leaves the old one whole.
 */
export async function writePrivateFile(
	filename: string,
	content: string,
	homeDir?: string
): Promise<void> {
	const dir = getCredentialsDir(homeDir);
	const path = join(dir, filename);
	// mkdir/open modes only apply on creation and go through the umask:
	// chmod both so an existing or umask-widened dir/file ends up 0700/0600.
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
	const temp = join(dir, `.${filename}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
	try {
		// `wx`: a new file, never one that already exists (nor a symlink to one).
		const handle = await open(temp, 'wx', 0o600);
		try {
			// Tightened before the content goes in; fail closed if we can't.
			await chmod(temp, 0o600);
			await handle.writeFile(content, 'utf-8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temp, path);
	} catch (error) {
		await unlink(temp).catch(() => {});
		throw error;
	}
}

/**
 * Writes the token to the keychain entry of `origin` and reads it back. A
 * store that refuses either step, or gives back another value, is reported
 * as unavailable: the caller keeps the token in the file.
 */
async function storeInKeychain(origin: string, token: string): Promise<boolean> {
	try {
		await osKeychain.set(origin, token);
		return (await osKeychain.get(origin)) === token;
	} catch {
		return false;
	}
}

function localDate(now: Date): string {
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Prints {@link NO_KEYCHAIN_WARNING} on stderr: always at login (`poli login`
 * prints it once its spinner is done, {@link warnNoKeychainAtLogin}),
 * otherwise once per day of use (the day of the last warning is kept beside
 * the credentials file).
 */
async function warnNoKeychain(homeDir: string | undefined, always: boolean): Promise<void> {
	const today = localDate(new Date());
	if (!always) {
		const stamp = await readFile(
			join(getCredentialsDir(homeDir), NO_KEYCHAIN_WARNING_FILENAME),
			'utf-8'
		).catch(() => '');
		if (stamp.trim() === today) return;
	}
	console.error(NO_KEYCHAIN_WARNING);
	await writePrivateFile(NO_KEYCHAIN_WARNING_FILENAME, `${today}\n`, homeDir).catch(() => {});
}

/** The warning of a login whose token went to the file ({@link saveSession} gave `file`). */
export function warnNoKeychainAtLogin(homeDir?: string): Promise<void> {
	return warnNoKeychain(homeDir, true);
}

export interface SaveSessionInput {
	origin: string;
	apiUrl?: string;
	email: string;
	session: string;
}

/**
 * Stores a new login (cli-spec §2, `poli login` step 5): the token in the
 * keychain entry of `origin` and a version 2 file without it, or, with no
 * keychain, the token in the file (`file` is returned: the caller prints
 * {@link warnNoKeychainAtLogin}). A login to another
 * origin deletes the previous origin's entry, once the new one is stored.
 */
export async function saveSession(input: SaveSessionInput, homeDir?: string): Promise<TokenStore> {
	const previous = await readCredentials(homeDir);
	const inKeychain = await storeInKeychain(input.origin, input.session);
	const tokenStore: TokenStore = inKeychain ? 'keychain' : 'file';
	await writeCredentialsFile(
		{
			version: 2,
			origin: input.origin,
			...(input.apiUrl !== undefined ? { apiUrl: input.apiUrl } : {}),
			email: input.email,
			tokenStore,
			...(inKeychain ? {} : { session: input.session }),
		},
		homeDir
	);
	if (previous && previous.origin !== input.origin) {
		try {
			await osKeychain.delete(previous.origin);
		} catch (error) {
			// Only worth a word when that origin's token was in the keychain.
			if (previous.tokenStore === 'keychain') {
				console.error(
					`Could not delete the session of ${previous.origin} from the OS keychain (${errorMessage(error)}). Delete the "${previous.origin}" entry of "poli-page" by hand.`
				);
			}
		}
	}
	return tokenStore;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The stored session is in the keychain, which refused to give it. Exits 4. */
export class KeychainReadError extends Error {
	readonly exitCode = ExitCode.NOT_AUTHENTICATED;
}

/**
 * The stored token, `null` when none is left (an entry deleted by a logout
 * from the editor). A token still in the file is moved to the keychain when
 * one is available (cli-spec §2, Migration): written, read back, and only
 * then dropped from the file. Without a keychain the file is left as it was
 * and the warning is printed once a day.
 */
async function resolveSessionToken(
	credentials: StoredCredentials,
	homeDir: string | undefined
): Promise<string | null> {
	if (credentials.tokenStore === 'keychain') {
		// A token the file should not hold: the rewrite drops it. One that
		// fails leaves the file as it was, for the next run to retry.
		if (credentials.staleSession) {
			await writeKeychainFile(credentials, homeDir).catch(() => {});
		}
		try {
			return await osKeychain.get(credentials.origin);
		} catch (error) {
			throw new KeychainReadError(
				`Could not read your session from the OS keychain (${errorMessage(error)}). Unlock it and try again, or run \`poli login\`.`
			);
		}
	}
	const token = credentials.session;
	if (!token) return null;
	if (await storeInKeychain(credentials.origin, token)) {
		// The token is in the keychain and in the file. A rewrite that fails
		// leaves the file whole (an atomic write): the token is used from it,
		// and the next run moves it again.
		await writeKeychainFile(credentials, homeDir).catch(() => {});
	} else {
		await warnNoKeychain(homeDir, false);
	}
	return token;
}

/** Rewrites the file as version 2 with the token in the keychain: no `session`. */
function writeKeychainFile(credentials: StoredCredentials, homeDir: string | undefined) {
	return writeCredentialsFile(
		{
			version: 2,
			origin: credentials.origin,
			...(credentials.apiUrl !== undefined ? { apiUrl: credentials.apiUrl } : {}),
			email: credentials.email,
			tokenStore: 'keychain',
		},
		homeDir
	);
}

export class SessionOriginError extends Error {
	readonly exitCode = ExitCode.NOT_AUTHENTICATED;
}

/** Refuses a session for any API origin other than the one that issued it. */
export function assertSessionOrigin(credentials: StoredCredentials, origin = apiOrigin()): void {
	if (credentials.origin !== origin) {
		throw new SessionOriginError(
			`Your session was issued by ${credentials.origin}, not ${origin}. Run \`poli login\` against ${origin}.`
		);
	}
}

/**
 * The session of `credentials` for the API this run talks to, `null` when
 * none is stored (no file, no token, or a keychain entry that is gone).
 * Refused for another origin before the token is read.
 */
export async function storedSessionToken(
	credentials: StoredCredentials | null,
	homeDir?: string,
	origin = apiOrigin()
): Promise<string | null> {
	if (!fileNamesSession(credentials)) return null;
	assertSessionOrigin(credentials, origin);
	return resolveSessionToken(credentials, homeDir);
}

/** {@link storedSessionToken}, which throws when no session is stored. */
export async function sessionFor(
	credentials: StoredCredentials,
	homeDir?: string,
	origin = apiOrigin()
): Promise<string> {
	const token = await storedSessionToken(credentials, homeDir, origin);
	if (token === null) throw new Error(NOT_LOGGED_IN);
	return token;
}

/** The stored session for the API this run talks to; throws when there is none. */
export async function getSessionToken(homeDir?: string, origin = apiOrigin()): Promise<string> {
	const credentials = await readCredentials(homeDir);
	if (!credentials) throw new Error(NOT_LOGGED_IN);
	return sessionFor(credentials, homeDir, origin);
}

/**
 * The API ended `token` (cli-spec §2, Session errors): deletes it where it is
 * stored, the keychain entry or the file's `session`, and keeps `origin`,
 * `apiUrl` and `email`. Only the stored session of `origin` is deleted, and
 * only when it is the one that was refused, not one a newer login stored.
 */
export async function forgetSession(
	origin: string,
	token: string,
	homeDir?: string
): Promise<void> {
	const credentials = await readCredentials(homeDir);
	if (!credentials || credentials.origin !== origin) return;
	if (credentials.tokenStore === 'keychain') {
		if ((await osKeychain.get(origin)) === token) await osKeychain.delete(origin);
		return;
	}
	if (credentials.session !== token) return;
	await writeCredentialsFile(
		{
			version: 2,
			origin: credentials.origin,
			...(credentials.apiUrl !== undefined ? { apiUrl: credentials.apiUrl } : {}),
			email: credentials.email,
			tokenStore: 'file',
		},
		homeDir
	);
}

export interface ClearedCredentials {
	/** The origin whose session was cleared: the file's, or this run's for a file it cannot read. */
	origin?: string;
	/** The stored token, when it could be read, for the revoke. */
	session?: string;
	/**
	 * Set when the file says the token is in the keychain but the keychain
	 * would not give it: the session could not be revoked.
	 */
	keychainReadError?: string;
	/** Set when the keychain entry could not be read or deleted and may still be there. */
	keychainError?: string;
	/** Set when the credentials file could not be deleted and is still on disk. */
	fileError?: string;
}

async function fileExists(path: string): Promise<boolean> {
	return stat(path).then(
		() => true,
		() => false
	);
}

/**
 * `poli logout`: deletes the keychain entry of the stored origin and the
 * credentials file, and gives back the token they held so it can be revoked.
 * A file this CLI cannot read (damaged, or of a later version) names no
 * origin: the entry of `fallbackOrigin`, the API this run talks to, is
 * cleared instead.
 */
export async function clearCredentials(
	credentials: StoredCredentials | null,
	homeDir?: string,
	fallbackOrigin: () => string = apiOrigin
): Promise<ClearedCredentials> {
	const result: ClearedCredentials = {};
	if (credentials?.session) result.session = credentials.session;
	const origin =
		credentials?.origin ??
		((await fileExists(getCredentialsPath(homeDir))) ? fallbackOrigin() : undefined);
	// The origin's entry is looked up whatever `tokenStore` says: the editor
	// may have moved the token there since the file was read.
	if (origin !== undefined) {
		result.origin = origin;
		let stored: string | null = null;
		let readError: string | undefined;
		try {
			stored = await osKeychain.get(origin);
		} catch (error) {
			readError = errorMessage(error);
		}
		if (stored !== null) result.session ??= stored;
		const inKeychain = credentials?.tokenStore === 'keychain';
		if (readError !== undefined && inKeychain && result.session === undefined) {
			result.keychainReadError = readError;
		}
		// The entry is deleted when it was found, and also when the file says
		// it is there but the store would not read it (it may still delete it).
		if (stored !== null || (readError !== undefined && inKeychain)) {
			try {
				await osKeychain.delete(origin);
			} catch (error) {
				result.keychainError = errorMessage(error);
			}
		}
	}
	await unlink(getCredentialsPath(homeDir)).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== 'ENOENT') result.fileError = errorMessage(error);
	});
	return result;
}
