import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
	// A file session is moved to the (fake) keychain: the rewrite goes here.
	let homeDir: string;

	beforeEach(async () => {
		homeDir = await mkdtemp(join(tmpdir(), 'poli-whoami-origin-'));
	});

	afterEach(async () => {
		readCredentials.mockReset();
		await rm(homeDir, { recursive: true, force: true });
	});

	it('refuses a session another origin issued, before any call', async () => {
		readCredentials.mockResolvedValue({
			origin: 'https://staging.poli.page',
			email,
			tokenStore: 'file',
			session: 'staging-session',
		});
		const getOrganizations = vi.fn(async () => []);

		await expect(
			executeWhoami({
				cwd: '/nonexistent',
				homeDir,
				apiClient: createFakeApiClient({ getOrganizations }),
			})
		).rejects.toMatchObject({
			message: expect.stringMatching(/issued by https:\/\/staging\.poli\.page/),
			exitCode: 4,
		});
		expect(getOrganizations).not.toHaveBeenCalled();
	});

	it('lists the organizations with the session it checked, without reading the credentials again', async () => {
		// A concurrent login could replace the file between two reads: the
		// session sent and the email shown are the ones of the single read.
		readCredentials
			.mockResolvedValueOnce({
				origin: 'https://api.poli.page',
				email,
				tokenStore: 'file',
				session: 'default-session',
			})
			.mockResolvedValue({
				origin: 'https://staging.poli.page',
				email: 'someone-else@test.com',
				tokenStore: 'file',
				session: 'staging-session',
			});
		const getOrganizations = vi.fn(async () => []);

		const result = await executeWhoami({
			cwd: '/nonexistent',
			homeDir,
			apiClient: createFakeApiClient({ getOrganizations }),
		});

		expect(result).toEqual({ mode: 'session-no-org', user: { email }, orgs: [] });
		expect(getOrganizations).toHaveBeenCalledWith('default-session');
		expect(readCredentials).toHaveBeenCalledTimes(1);
	});
});
