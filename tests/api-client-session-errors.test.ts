import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
	AccountDeletionScheduledError,
	createApiClient,
	DeviceSessionNotAllowedError,
	OrgDeletionScheduledError,
	InvalidApiKeyError,
	MissingApiKeyError,
	SESSION_MESSAGES,
	SessionEndedError,
} from '../src/api-client.js';
import { getSessionToken, readCredentials } from '../src/credentials.js';
import { ExitCode, errorToExitCode } from '../src/exit-codes.js';
import { writeManifest } from '../src/manifest.js';
import { createProgram } from '../src/program.js';
import { fakeKeyring } from './helpers/fake-keyring.js';
import { testApiKey } from './helpers/api-key.js';
import { stubHome } from './helpers/fake-home.js';
import { seedSession } from './helpers/session.js';

const ORIGIN = 'https://api.poli.page';
const SESSION = 'session-token';
const ORG_ID = '3b241101-e2bb-4255-8caf-4136c566a962';

function answer(status: number, body: unknown) {
	vi.stubGlobal(
		'fetch',
		vi.fn(
			async () =>
				new Response(JSON.stringify(body), {
					status,
					headers: { 'Content-Type': 'application/json' },
				})
		)
	);
}

describe('session errors (cli-spec §2, Session errors)', () => {
	let fakeHome: string;

	beforeEach(async () => {
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-session-errors-'));
		stubHome(fakeHome);
		vi.stubEnv('POLI_API_URL', '');
		vi.stubEnv('POLI_PAGE_API_KEY', '');
		await seedSession(
			{ session: SESSION, apiUrl: ORIGIN, user: { email: 'xavier@test.com' } },
			fakeHome
		);
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		await rm(fakeHome, { recursive: true, force: true });
	});

	const sessionKept = {
		origin: ORIGIN,
		apiUrl: ORIGIN,
		email: 'xavier@test.com',
		tokenStore: 'keychain',
	};

	describe('401 on a call made with the session', () => {
		it.each([
			[
				'SESSION_EXPIRED on /v1/*',
				'SESSION_EXPIRED',
				() => createApiClient(ORIGIN).getMe(`Bearer ${SESSION}`, ORG_ID),
			],
			[
				'SESSION_EXPIRED on /api/*',
				'SESSION_EXPIRED',
				() => createApiClient(ORIGIN).getOrganizations(SESSION),
			],
			[
				'UNAUTHORIZED on /api/*',
				'UNAUTHORIZED',
				() => createApiClient(ORIGIN).getOrganizations(SESSION),
			],
			[
				'MISSING_API_KEY on /v1/*',
				'MISSING_API_KEY',
				() => createApiClient(ORIGIN).getMe(`Bearer ${SESSION}`, ORG_ID),
			],
		])(
			'%s deletes the token, keeps origin, apiUrl and email, and exits 4',
			async (_label, code, call) => {
				answer(401, { error: code, requestId: 'r' });

				const error = await call().catch((e: unknown) => e);

				expect(error).toBeInstanceOf(SessionEndedError);
				expect((error as Error).message).toBe(
					'Your session has ended (expired or revoked). Run `poli login`.'
				);
				expect(errorToExitCode(error)).toBe(ExitCode.NOT_AUTHENTICATED);
				expect(fakeKeyring.get('poli-page', ORIGIN)).toBeUndefined();
				expect(await readCredentials(fakeHome)).toEqual(sessionKept);
			}
		);

		it('deletes the session field of a file store', async () => {
			fakeKeyring.available = false;
			await seedSession(
				{ session: SESSION, apiUrl: ORIGIN, user: { email: 'xavier@test.com' } },
				fakeHome
			);
			answer(401, { error: 'SESSION_EXPIRED' });

			const error = await createApiClient(ORIGIN)
				.getOrganizations(SESSION)
				.catch((e: unknown) => e);

			expect(error).toBeInstanceOf(SessionEndedError);
			expect(await readCredentials(fakeHome)).toEqual({ ...sessionKept, tokenStore: 'file' });
		});

		it('prints the message and exits 4 from a command', async () => {
			const projectDir = await mkdtemp(join(tmpdir(), 'poli-session-errors-project-'));
			try {
				await writeManifest(projectDir, {
					project: { name: 'p' },
					cloud: {
						orgSlug: 'acme',
						orgId: ORG_ID,
						projectSlug: 'p',
						projectId: '8274f64d-4ea2-4f96-b596-5727a7b17268',
					},
				});
				vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
				const errors: string[] = [];
				vi.spyOn(console, 'error').mockImplementation((msg: unknown = '') => {
					errors.push(stripVTControlCharacters(String(msg)));
				});
				vi.spyOn(console, 'log').mockImplementation(() => {});
				const savedExitCode = process.exitCode;
				process.exitCode = undefined;
				answer(401, { error: 'SESSION_EXPIRED' });
				try {
					await createProgram().parseAsync(['whoami'], { from: 'user' });
					expect(errors).toEqual([SESSION_MESSAGES.SESSION_ENDED]);
					expect(process.exitCode).toBe(ExitCode.NOT_AUTHENTICATED);
				} finally {
					process.exitCode = savedExitCode;
				}
				await expect(getSessionToken(fakeHome, ORIGIN)).rejects.toThrow(/Not logged in/);
			} finally {
				await rm(projectDir, { recursive: true, force: true });
			}
		});

		it('keeps a session that is not the one the API refused', async () => {
			answer(401, { error: 'SESSION_EXPIRED' });
			const error = await createApiClient(ORIGIN)
				.getOrganizations('a-token-from-another-login')
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(SessionEndedError);
			expect(fakeKeyring.get('poli-page', ORIGIN)).toBe(SESSION);
		});

		it('keeps the session on a 401 that does not end it (MISSING_API_KEY outside /v1/*)', async () => {
			answer(401, { error: 'MISSING_API_KEY' });
			const error = await createApiClient(ORIGIN)
				.getOrganizations(SESSION)
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(MissingApiKeyError);
			expect(fakeKeyring.get('poli-page', ORIGIN)).toBe(SESSION);
		});
	});

	describe('deletion scheduled on a call made with the session (api-spec §15bis.12)', () => {
		it.each([
			[401, 'ORGANIZATION_DELETION_SCHEDULED', OrgDeletionScheduledError, '/v1/*'],
			[403, 'ORGANIZATION_DELETION_SCHEDULED', OrgDeletionScheduledError, '/v1/*'],
			[401, 'ACCOUNT_DELETION_SCHEDULED', AccountDeletionScheduledError, '/v1/*'],
			[403, 'ACCOUNT_DELETION_SCHEDULED', AccountDeletionScheduledError, '/v1/*'],
			[401, 'ORGANIZATION_DELETION_SCHEDULED', OrgDeletionScheduledError, '/api/*'],
			[403, 'ACCOUNT_DELETION_SCHEDULED', AccountDeletionScheduledError, '/api/*'],
		] as const)(
			'%i %s on %s is not a session end: the stored session stays, exit 5',
			async (status, code, type, family) => {
				answer(status, { error: code });

				const client = createApiClient(ORIGIN);
				const error = await (
					family === '/v1/*'
						? client.getMe(`Bearer ${SESSION}`, ORG_ID)
						: client.getOrganizations(SESSION)
				).catch((e: unknown) => e);

				expect(error).toBeInstanceOf(type);
				expect(error).not.toBeInstanceOf(SessionEndedError);
				expect(errorToExitCode(error)).toBe(ExitCode.NOT_AUTHORIZED);
				expect(fakeKeyring.get('poli-page', ORIGIN)).toBe(SESSION);
				expect(await readCredentials(fakeHome)).toEqual(sessionKept);
			}
		);
	});

	describe('401 on a call made with POLI_PAGE_API_KEY', () => {
		it.each([
			['MISSING_API_KEY', MissingApiKeyError],
			['INVALID_API_KEY', InvalidApiKeyError],
		] as const)(
			'%s keeps the key error and does not touch the stored session',
			async (code, type) => {
				answer(401, { error: code });

				const error = await createApiClient(ORIGIN)
					.getMe(`Bearer ${testApiKey('live')}`)
					.catch((e: unknown) => e);

				expect(error).toBeInstanceOf(type);
				expect(error).not.toBeInstanceOf(SessionEndedError);
				expect(errorToExitCode(error)).toBe(ExitCode.NOT_AUTHENTICATED);
				expect(fakeKeyring.get('poli-page', ORIGIN)).toBe(SESSION);
				expect(await readCredentials(fakeHome)).toEqual(sessionKept);
			}
		);

		it.each([
			['ORGANIZATION_DELETION_SCHEDULED', OrgDeletionScheduledError],
			['ACCOUNT_DELETION_SCHEDULED', AccountDeletionScheduledError],
		] as const)(
			'%s is not reported as a key error, exits 5, and does not touch the stored session',
			async (code, type) => {
				answer(401, { error: code });

				const error = await createApiClient(ORIGIN)
					.getMe(`Bearer ${testApiKey('live')}`)
					.catch((e: unknown) => e);

				expect(error).toBeInstanceOf(type);
				expect(error).not.toBeInstanceOf(InvalidApiKeyError);
				expect(errorToExitCode(error)).toBe(ExitCode.NOT_AUTHORIZED);
				expect(fakeKeyring.get('poli-page', ORIGIN)).toBe(SESSION);
			}
		);
	});

	describe('403 DEVICE_SESSION_NOT_ALLOWED', () => {
		it('names the dashboard URL of the body and exits 4, keeping the session', async () => {
			answer(403, {
				error: 'DEVICE_SESSION_NOT_ALLOWED',
				dashboardUrl: 'https://app.poli.page',
			});

			const error = await createApiClient(ORIGIN)
				.getOrganizations(SESSION)
				.catch((e: unknown) => e);

			expect(error).toBeInstanceOf(DeviceSessionNotAllowedError);
			expect((error as Error).message).toBe(
				'This action needs the dashboard: https://app.poli.page'
			);
			expect(errorToExitCode(error)).toBe(ExitCode.NOT_AUTHENTICATED);
			expect(fakeKeyring.get('poli-page', ORIGIN)).toBe(SESSION);
		});

		it.each([
			['javascript:alert(1)'],
			['not a url'],
			['https://app.poli.page/\u001b[2Jcleared'],
			['https://app.poli.page/\u009b2J'],
			[' https://app.poli.page'],
			['https://app.poli.page/\nforged line'],
			[42],
			[undefined],
		])('leaves out a dashboardUrl that is not an http(s) URL (%s)', async (dashboardUrl) => {
			answer(403, { error: 'DEVICE_SESSION_NOT_ALLOWED', dashboardUrl });

			const error = await createApiClient(ORIGIN)
				.getOrganizations(SESSION)
				.catch((e: unknown) => e);

			expect(error).toBeInstanceOf(DeviceSessionNotAllowedError);
			expect((error as Error).message).toBe('This action needs the dashboard.');
		});
	});
});
