/**
 * The session token's entry in the OS credential store (cli-spec §2,
 * Credential storage). The desktop editor reads and writes the same entry
 * through the same library, so a login from one is a login from the other:
 * change nothing here without changing the editor's side.
 *
 * | OS      | Store                                   | Entry                                              |
 * | ------- | --------------------------------------- | -------------------------------------------------- |
 * | macOS   | login keychain, generic password        | service `poli-page`, account = the API origin      |
 * | Windows | Credential Manager, generic credential  | target `poli-page:<origin>`, user name = origin    |
 * | Linux   | Secret Service (GNOME Keyring, KWallet) | service `poli-page`, user name = origin            |
 *
 * The value is the bare session token.
 */

export const KEYCHAIN_SERVICE = 'poli-page';

/**
 * One origin's session token in the OS credential store. Every method rejects
 * when the store cannot be used, or does not answer in time.
 */
export interface Keychain {
	/** The token stored for `origin`, `null` when there is none. */
	get(origin: string): Promise<string | null>;
	set(origin: string, token: string): Promise<void>;
	/** `true` when an entry was deleted, `false` when there was none. */
	delete(origin: string): Promise<boolean>;
}

type KeyringModule = typeof import('@napi-rs/keyring');

let keyringModule: Promise<KeyringModule> | undefined;

/**
 * The native module is loaded on first use, never at startup: a platform it
 * has no binary for (or a broken install) then only loses the keychain, and
 * the caller falls back to the credentials file.
 */
function loadKeyring(): Promise<KeyringModule> {
	keyringModule ??= import('@napi-rs/keyring');
	return keyringModule;
}

async function entryFor(origin: string) {
	const { AsyncEntry } = await loadKeyring();
	// Windows: the default target would be `<origin>.poli-page`; the shared
	// entry is `poli-page:<origin>`. The target means something else on macOS
	// (the keychain's domain) and Linux (the collection), so it is set on
	// Windows only.
	if (process.platform === 'win32') {
		return AsyncEntry.withTarget(`${KEYCHAIN_SERVICE}:${origin}`, KEYCHAIN_SERVICE, origin);
	}
	// Linux: the library would fall back to the kernel keyring, which is not
	// persisted across reboots and is not the store the editor reads. Without
	// a Secret Service the entry is refused and the token goes to the file.
	return new AsyncEntry(KEYCHAIN_SERVICE, origin, { linux: { store: 'secret-service' } });
}

/**
 * How long one keychain call may take. A locked Linux Secret Service can wait
 * forever on an unlock prompt nobody answers (a headless or SSH session): the
 * call is then given up and the store counts as unavailable.
 */
export const KEYCHAIN_TIMEOUT_MS = 5000;

/** A keychain call that did not answer within {@link KEYCHAIN_TIMEOUT_MS}. */
export class KeychainTimeoutError extends Error {}

let unresponsive = false;

/**
 * `true` once a keychain call has been given up. The native call keeps one
 * thread of libuv's pool, and the event loop alive, until the store answers:
 * the process has to exit by itself when its command is done (`index.ts`).
 * Every later call is refused at once, so no other call blocks another thread.
 */
export function keychainUnresponsive(): boolean {
	return unresponsive;
}

/** Forgets a given-up call. Tests only: in a real run the native call is still blocked. */
export function resetKeychainUnresponsive(): void {
	unresponsive = false;
}

/**
 * Runs one keychain call, rejected with {@link KeychainTimeoutError} when it
 * takes longer than {@link KEYCHAIN_TIMEOUT_MS}. The signal is passed to the
 * library, which cancels a call still queued; one already running in the
 * native store cannot be cancelled, so the timeout does not wait for it.
 */
async function withTimeout<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
	if (unresponsive) {
		throw new KeychainTimeoutError('the OS keychain did not answer an earlier request');
	}
	const controller = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			unresponsive = true;
			const error = new KeychainTimeoutError(
				`the OS keychain did not answer within ${KEYCHAIN_TIMEOUT_MS / 1000} s`
			);
			controller.abort(error);
			reject(error);
		}, KEYCHAIN_TIMEOUT_MS);
	});
	try {
		return await Promise.race([call(controller.signal), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** The OS credential store through `@napi-rs/keyring`. */
export const osKeychain: Keychain = {
	get(origin) {
		return withTimeout(async (signal) => (await entryFor(origin)).getPassword(signal));
	},
	set(origin, token) {
		return withTimeout(async (signal) => (await entryFor(origin)).setPassword(token, signal));
	},
	delete(origin) {
		return withTimeout(async (signal) => (await entryFor(origin)).deleteCredential(signal));
	},
};
