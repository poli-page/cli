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

/** One origin's session token in the OS credential store. Every method rejects when the store cannot be used. */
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

/** The OS credential store through `@napi-rs/keyring`. */
export const osKeychain: Keychain = {
	async get(origin) {
		return (await entryFor(origin)).getPassword();
	},
	async set(origin, token) {
		await (await entryFor(origin)).setPassword(token);
	},
	async delete(origin) {
		return (await entryFor(origin)).deleteCredential();
	},
};
