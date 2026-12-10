/**
 * An in-memory stand-in for `@napi-rs/keyring`, installed for every test by
 * `tests/setup.ts`: no test reads or writes the real OS credential store.
 * `fakeKeyring.available = false` makes the store refuse every call, as on a
 * Linux host without a Secret Service.
 */
export interface FakeEntryOptions {
	linux?: { store?: string };
}

export interface CreatedEntry {
	target: string | undefined;
	service: string;
	username: string;
	options: FakeEntryOptions | undefined;
}

export const fakeKeyring = {
	/** `service\u0000username` → password. */
	entries: new Map<string, string>(),
	available: true,
	/** Refuse `setPassword` only (the store takes no write, reads still work). */
	refuseWrites: false,
	/** Refuse `deleteCredential` only. */
	refuseDeletes: false,
	/** `getPassword` gives back this value instead of the stored one (a failed read-back). */
	readBackOverride: undefined as string | null | undefined,
	/**
	 * Every call waits forever, whatever its signal says, as a native call
	 * blocked on an unlock prompt nobody answers (the library cannot cancel
	 * a call once it runs).
	 */
	hang: false,
	/** How many calls are waiting forever because of `hang`. */
	hanging: 0,
	/** The signal of every call, in order. */
	signals: [] as Array<AbortSignal | undefined>,
	/** Every entry the code under test opened, in order. */
	created: [] as CreatedEntry[],

	reset(): void {
		this.entries.clear();
		this.available = true;
		this.refuseWrites = false;
		this.refuseDeletes = false;
		this.readBackOverride = undefined;
		this.hang = false;
		this.hanging = 0;
		this.signals = [];
		this.created = [];
	},

	get(service: string, username: string): string | undefined {
		return this.entries.get(`${service}\u0000${username}`);
	},

	set(service: string, username: string, password: string): void {
		this.entries.set(`${service}\u0000${username}`, password);
	},
};

function unavailable(): Error {
	return Object.assign(new Error('Platform failure: no secret service'), {
		code: 'GenericFailure',
	});
}

/** Records the call's signal; never settles while `hang` is set. */
function call(signal: AbortSignal | undefined): Promise<void> {
	fakeKeyring.signals.push(signal);
	if (!fakeKeyring.hang) return Promise.resolve();
	fakeKeyring.hanging += 1;
	return new Promise(() => {});
}

export class FakeAsyncEntry {
	private readonly key: string;

	constructor(
		readonly service: string,
		readonly username: string,
		options?: FakeEntryOptions,
		target?: string
	) {
		if (!fakeKeyring.available) throw unavailable();
		this.key = `${service}\u0000${username}`;
		fakeKeyring.created.push({ target, service, username, options });
	}

	static withTarget(
		target: string,
		service: string,
		username: string,
		options?: FakeEntryOptions
	): FakeAsyncEntry {
		return new FakeAsyncEntry(service, username, options, target);
	}

	async setPassword(password: string, signal?: AbortSignal): Promise<void> {
		await call(signal);
		if (!fakeKeyring.available || fakeKeyring.refuseWrites) throw unavailable();
		fakeKeyring.entries.set(this.key, password);
	}

	async getPassword(signal?: AbortSignal): Promise<string | null> {
		await call(signal);
		if (!fakeKeyring.available) throw unavailable();
		if (fakeKeyring.readBackOverride !== undefined) return fakeKeyring.readBackOverride;
		return fakeKeyring.entries.get(this.key) ?? null;
	}

	async deleteCredential(signal?: AbortSignal): Promise<boolean> {
		await call(signal);
		if (!fakeKeyring.available || fakeKeyring.refuseDeletes) throw unavailable();
		return fakeKeyring.entries.delete(this.key);
	}
}
