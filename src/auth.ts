import { hasStoredSession, readCredentials, storedSessionToken } from './credentials.js';

export type AuthContext =
	| {
			mode: 'session';
			session: string;
			authorization: string;
			orgIdHeader: string;
			/** The email stored with the session, for display only. */
			email: string;
	  }
	| {
			mode: 'api-key';
			authorization: string;
			orgIdHeader?: undefined;
			/** The environment the key is bound to, read from its prefix (K1). */
			environment: string;
			/** A `poli login` session is stored but set aside for the key. */
			sessionIgnored?: true;
	  };

export const SESSION_IGNORED_HINT =
	'Your `poli login` session is not used while POLI_PAGE_API_KEY is set: unset it to use the session.';

/**
 * A session is stored, for a folder linked to no cloud project. It carries
 * the session, already read and checked against this run's origin, and the
 * email stored with it, for a command that can work without the link
 * (`poli whoami`); the token is kept out of what the error prints.
 */
export class ProjectNotLinkedError extends Error {
	readonly #session: string;

	constructor(
		session: string,
		readonly email: string
	) {
		super("This folder isn't linked to a cloud project. Run `poli link` first.");
		this.#session = session;
	}

	get session(): string {
		return this.#session;
	}
}

export interface ResolveAuthOptions {
	manifestOrgId?: string;
	homeDir?: string;
}

// `pp_{environment}_{32 lowercase hex}`, the full-key regex the API publishes
// for clients; the lookahead caps the environment name at 20 characters.
const API_KEY = /^pp_(?=[a-z][a-z0-9-]{0,19}_)[a-z][a-z0-9]*(?:-[a-z0-9]+)*_[0-9a-f]{32}$/;

// A set key is an explicit choice for this shell, so it beats the stored
// session (e.g. a sandbox key exported to act with less than the full session).
export async function resolveAuth(options: ResolveAuthOptions = {}): Promise<AuthContext> {
	const envKey = process.env.POLI_PAGE_API_KEY;
	const credentials = await readCredentials(options.homeDir);
	if (envKey) {
		const sessionStored = await hasStoredSession(credentials);
		if (!API_KEY.test(envKey)) {
			throw new Error(
				`POLI_PAGE_API_KEY must be a Poli Page API key: \`pp_<environment>_…\` (e.g. \`pp_sandbox_…\`, \`pp_live_…\`), the environment name followed by 32 lowercase hex characters.${sessionStored ? ` ${SESSION_IGNORED_HINT}` : ''}`
			);
		}
		return {
			mode: 'api-key',
			authorization: `Bearer ${envKey}`,
			environment: envKey.slice('pp_'.length, envKey.indexOf('_', 'pp_'.length)),
			...(sessionStored ? { sessionIgnored: true as const } : {}),
		};
	}

	// Read before the link is checked: a file whose keychain entry is gone
	// is no session, and says "Not logged in" rather than "not linked".
	const session = await storedSessionToken(credentials, options.homeDir);
	if (credentials && session !== null) {
		if (!options.manifestOrgId) throw new ProjectNotLinkedError(session, credentials.email);
		return {
			mode: 'session',
			session,
			authorization: `Bearer ${session}`,
			orgIdHeader: options.manifestOrgId,
			email: credentials.email,
		};
	}

	throw new Error('Not logged in. Run `poli login` or set POLI_PAGE_API_KEY.');
}
