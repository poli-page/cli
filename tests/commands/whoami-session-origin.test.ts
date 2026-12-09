import { describe, it, expect, vi, afterEach } from 'vitest';
import type { StoredCredentials } from '../../src/credentials.js';
import { createFakeApiClient } from '../helpers/fake-api-client.js';

const readCredentials = vi.fn<() => Promise<StoredCredentials | null>>();

vi.mock('../../src/credentials.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/credentials.js')>()),
	readCredentials: () => readCredentials(),
}));

const { executeWhoami } = await import('../../src/commands/auth.js');

const email = 'xavier@test.com';

describe('poli whoami, session without a linked project', () => {
	afterEach(() => {
		readCredentials.mockReset();
	});

	it('does not send a session another origin issued when the credentials change between reads', async () => {
		// resolveAuth reads a default-origin session; a concurrent login then
		// replaces it with one from another API before the fallback rereads it.
		readCredentials
			.mockResolvedValueOnce({
				origin: 'https://api.poli.page',
				email,
				tokenStore: 'file',
				session: 'default-session',
			})
			.mockResolvedValueOnce({
				origin: 'https://staging.poli.page',
				email,
				tokenStore: 'file',
				session: 'staging-session',
			});
		const getOrganizations = vi.fn(async () => []);

		await expect(
			executeWhoami({ cwd: '/nonexistent', apiClient: createFakeApiClient({ getOrganizations }) })
		).rejects.toMatchObject({
			message: expect.stringMatching(/issued by https:\/\/staging\.poli\.page/),
			exitCode: 4,
		});
		expect(getOrganizations).not.toHaveBeenCalled();
	});
});
