import { saveSession } from '../../src/credentials.js';
import { DEFAULT_API_URL } from '../../src/api-origin.js';

export interface TestSession {
	session: string;
	/** Defaults to the default API origin. */
	origin?: string;
	apiUrl?: string;
	/** Only `email` is stored; `id` and `name` are what login receives. */
	user?: { email: string; id?: string; name?: string };
}

/** Stores a `poli login` session as login does (keychain entry + version 2 file). */
export async function seedSession(input: TestSession, homeDir: string): Promise<void> {
	await saveSession(
		{
			origin: input.origin ?? DEFAULT_API_URL,
			...(input.apiUrl !== undefined ? { apiUrl: input.apiUrl } : {}),
			email: input.user?.email ?? 'x@test.com',
			session: input.session,
		},
		homeDir
	);
}
