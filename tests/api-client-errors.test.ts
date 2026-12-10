import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	createApiClient,
	ApiError,
	QuotaExceededError,
	OverageCapError,
	OrgPaymentGraceError,
	OrgCancelledError,
	OrgPurgedError,
	OrgMigratingError,
	MissingOrgContextError,
	NotAMemberError,
	ThumbnailsNotAvailableError,
	DocumentNotFoundError,
	DocumentGoneError,
	EnvironmentProtectedError,
	EnvironmentNotFoundError,
	UnsupportedFileTypeError,
	InsufficientRoleError,
	MissingApiKeyError,
	InvalidApiKeyError,
	ApiKeyExpiredError,
	ProjectOutOfScopeError,
	ProjectNotFoundError,
	ProjectRoleRequiredError,
	ProjectAccessRequiresProError,
	PROJECT_ACCESS_MESSAGES,
	OrgDeletionScheduledError,
	AccountDeletionScheduledError,
	DELETION_MESSAGES,
	NetworkError,
} from '../src/api-client.js';
import { ExitCode, errorToExitCode } from '../src/exit-codes.js';
import realResponses from './fixtures/api-error-responses.json';
import { testApiKey } from './helpers/api-key.js';

function mockFetchOnce(
	status: number,
	body: unknown,
	headers: Record<string, string> = {}
) {
	const response = new Response(typeof body === 'string' ? body : JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers },
	});
	vi.stubGlobal(
		'fetch',
		vi.fn().mockResolvedValue(response)
	);
}

/**
 * The API error envelope (api-spec §4.1, `packages/api/src/middleware/error-handler.ts`):
 * the code is a string in `error`, the human-readable reason is the optional `detail`.
 */
function envelope(code: string, detail?: string) {
	return {
		error: code,
		...(detail !== undefined ? { detail } : {}),
		requestId: 'req-test',
	};
}

describe('api-client error mapping', () => {
	beforeEach(() => {
		// Each test sets its own fetch mock
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	function callAnyEndpoint() {
		const client = createApiClient('https://api.poli.page');
		return client.getOrganizations('session-token');
	}

	describe('typed error classes for known API codes', () => {
		it('maps 429 QUOTA_EXCEEDED → QuotaExceededError, message from detail, Retry-After', async () => {
			mockFetchOnce(429, envelope('QUOTA_EXCEEDED', 'Free plan: 100/mo'), {
				'Retry-After': '12345',
			});
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err).toBeInstanceOf(QuotaExceededError);
			expect(err).toBeInstanceOf(ApiError);
			expect(err.code).toBe('QUOTA_EXCEEDED');
			expect(err.httpStatus).toBe(429);
			expect(err.retryAfter).toBe(12345);
			expect(err.message).toBe('Free plan: 100/mo');
		});

		const typedCases: Array<[string, number, new (message: string) => ApiError]> = [
			['QUOTA_EXCEEDED', 429, QuotaExceededError],
			['OVERAGE_CAP_EXCEEDED', 429, OverageCapError],
			['ORGANIZATION_PAYMENT_GRACE', 403, OrgPaymentGraceError],
			['ORGANIZATION_CANCELLED', 403, OrgCancelledError],
			['ORGANIZATION_PURGED', 410, OrgPurgedError],
			['ORGANIZATION_MIGRATING', 503, OrgMigratingError],
			['MISSING_ORG_CONTEXT', 400, MissingOrgContextError],
			['NOT_A_MEMBER', 403, NotAMemberError],
			['THUMBNAILS_NOT_AVAILABLE', 403, ThumbnailsNotAvailableError],
			['DOCUMENT_NOT_FOUND', 404, DocumentNotFoundError],
			['DOCUMENT_GONE', 410, DocumentGoneError],
			['ENVIRONMENT_PROTECTED', 403, EnvironmentProtectedError],
			['ENVIRONMENT_NOT_FOUND', 404, EnvironmentNotFoundError],
			['UNSUPPORTED_FILE_TYPE', 400, UnsupportedFileTypeError],
			['INSUFFICIENT_ROLE', 403, InsufficientRoleError],
		];

		it.each(typedCases)(
			'maps %s (%i) with a detail → typed error carrying the detail',
			async (code, status, ctor) => {
				mockFetchOnce(status, envelope(code, `why ${code} happened`));
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err).toBeInstanceOf(ctor);
				expect(err.code).toBe(code);
				expect(err.httpStatus).toBe(status);
				expect(err.message).toBe(`why ${code} happened`);
			}
		);

		it.each(typedCases)(
			'maps %s (%i) without a detail → typed error, message names status + code',
			async (code, status, ctor) => {
				mockFetchOnce(status, envelope(code));
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err).toBeInstanceOf(ctor);
				expect(err.message).toBe(`${status} ${code}`);
			}
		);

		const keyCases: Array<[string, number, new (message: string) => ApiError, number, string]> = [
			[
				'MISSING_API_KEY',
				401,
				MissingApiKeyError,
				ExitCode.NOT_AUTHENTICATED,
				'Not authenticated: your session has expired or no API key was sent. Run `poli login`, or set POLI_PAGE_API_KEY to a key created in the dashboard (API keys).',
			],
			[
				'INVALID_API_KEY',
				401,
				InvalidApiKeyError,
				ExitCode.NOT_AUTHENTICATED,
				'This API key is not valid: it is unknown or was revoked, its environment was deleted, or its service account was disabled or deleted. Create a new one in the dashboard (API keys) and update POLI_PAGE_API_KEY.',
			],
			[
				'API_KEY_EXPIRED',
				401,
				ApiKeyExpiredError,
				ExitCode.NOT_AUTHENTICATED,
				'Your API key has expired. Create a new one in the dashboard (API keys) and update POLI_PAGE_API_KEY.',
			],
			[
				'PROJECT_OUT_OF_SCOPE',
				403,
				ProjectOutOfScopeError,
				ExitCode.NOT_AUTHORIZED,
				'This API key is restricted to other projects. Use a key that includes this project, or create one in the dashboard (API keys).',
			],
		];

		it.each(keyCases)(
			'maps %s (%i) to a typed error, the spec message and its exit code',
			async (code, status, ctor, exit, message) => {
				mockFetchOnce(status, envelope(code, 'server detail'));
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err).toBeInstanceOf(ctor);
				expect(err.code).toBe(code);
				expect(err.httpStatus).toBe(status);
				expect(err.message).toBe(message);
				expect(errorToExitCode(err)).toBe(exit);
			}
		);

		describe('project access errors', () => {
			it('maps PROJECT_NOT_FOUND to ProjectNotFoundError with the fixed message', async () => {
				mockFetchOnce(404, envelope('PROJECT_NOT_FOUND', 'server detail'));
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err).toBeInstanceOf(ProjectNotFoundError);
				expect(err.code).toBe('PROJECT_NOT_FOUND');
				expect(err.httpStatus).toBe(404);
				expect(err.message).toBe(
					'Project not found: it does not exist in this organization, or it is restricted and you have no access to it. Check the project slug, or ask an owner or admin of the organization for access. In a linked folder whose project is gone, run `poli unlink`, then `poli link`.'
				);
				expect(err.message).toBe(PROJECT_ACCESS_MESSAGES.PROJECT_NOT_FOUND);
				expect(errorToExitCode(err)).toBe(ExitCode.INVALID_USAGE);
			});

			it('maps PROJECT_ROLE_REQUIRED and reads requiredRole', async () => {
				mockFetchOnce(403, { ...envelope('PROJECT_ROLE_REQUIRED'), requiredRole: 'maintainer' });
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err).toBeInstanceOf(ProjectRoleRequiredError);
				expect(err.code).toBe('PROJECT_ROLE_REQUIRED');
				expect(err.httpStatus).toBe(403);
				expect(err.requiredRole).toBe('maintainer');
				expect(err.message).toBe(
					'Your role on this project is too low: this needs the maintainer role. Ask a maintainer of the project, or an owner or admin of the organization, to grant it to you.'
				);
				expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHORIZED);
			});

			it.each([['admin\n'], [42], [undefined]])(
				'ignores an unknown requiredRole (%j)',
				async (requiredRole) => {
					mockFetchOnce(403, { ...envelope('PROJECT_ROLE_REQUIRED'), requiredRole });
					const err = await callAnyEndpoint().catch((e) => e);
					expect(err).toBeInstanceOf(ProjectRoleRequiredError);
					expect(err.requiredRole).toBeNull();
					expect(err.message).toBe(
						'Your role on this project is too low for this action. Ask a maintainer of the project, or an owner or admin of the organization, to grant it to you.'
					);
				}
			);

			it('maps PROJECT_ACCESS_REQUIRES_PRO', async () => {
				mockFetchOnce(403, envelope('PROJECT_ACCESS_REQUIRES_PRO', 'server detail'));
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err).toBeInstanceOf(ProjectAccessRequiresProError);
				expect(err.code).toBe('PROJECT_ACCESS_REQUIRES_PRO');
				expect(err.httpStatus).toBe(403);
				expect(err.message).toBe(
					'Restricting a project needs the Pro plan or above. Run `poli link` without `--access restricted` or `--team`, or upgrade the organization in the dashboard (Billing).'
				);
				expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHORIZED);
			});
		});

		describe('deletion errors (api-spec §15bis.12)', () => {
			it.each([
				['ORGANIZATION_DELETION_SCHEDULED', 403, OrgDeletionScheduledError],
				['ORGANIZATION_DELETION_SCHEDULED', 401, OrgDeletionScheduledError],
				['ACCOUNT_DELETION_SCHEDULED', 403, AccountDeletionScheduledError],
				['ACCOUNT_DELETION_SCHEDULED', 401, AccountDeletionScheduledError],
			] as const)(
				'maps %s (%i) to its class with the fixed message, keeps the status, and exits 5',
				async (code, status, ctor) => {
					mockFetchOnce(status, envelope(code, `server says ${code}`));
					const err = await callAnyEndpoint().catch((e) => e);
					expect(err).toBeInstanceOf(ctor);
					expect(err.code).toBe(code);
					expect(err.httpStatus).toBe(status);
					expect(err.message).toBe(DELETION_MESSAGES[code]);
					expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHORIZED);
				}
			);

			it('a 401 ORGANIZATION_DELETION_SCHEDULED on an API key is not reported as an invalid key', async () => {
				mockFetchOnce(401, envelope('ORGANIZATION_DELETION_SCHEDULED'));
				const err = await createApiClient('https://api.poli.page')
					.getMe(`Bearer ${testApiKey('live')}`)
					.catch((e) => e);
				expect(err).toBeInstanceOf(OrgDeletionScheduledError);
				expect(err).not.toBeInstanceOf(InvalidApiKeyError);
				expect(err.message).toBe(
					'This organization is scheduled for deletion: until then it is read-only, and its API keys are refused. An owner can cancel the deletion in the dashboard (organization settings).'
				);
				expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHORIZED);
			});

			it('reads the account message as the spec gives it', async () => {
				mockFetchOnce(401, envelope('ACCOUNT_DELETION_SCHEDULED'));
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err.message).toBe(
					'Your account is scheduled for deletion: until then, Poli Page refuses your session and your personal API keys. Sign in to the dashboard to cancel the deletion.'
				);
			});
		});

		it('keeps an unrelated unknown API code at exit 3', async () => {
			mockFetchOnce(401, envelope('SOMETHING_NEW'));
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err.constructor).toBe(ApiError);
			expect(errorToExitCode(err)).toBe(ExitCode.NETWORK_OR_API_ERROR);
		});

		it('has no typed class for PAYMENT_REQUIRED: the payment-grace block is 403 ORGANIZATION_PAYMENT_GRACE (#399)', async () => {
			mockFetchOnce(402, envelope('PAYMENT_REQUIRED'));
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err.constructor).toBe(ApiError);
			expect(err.code).toBe('PAYMENT_REQUIRED');
			expect(err.httpStatus).toBe(402);
		});

		// Versions, push and system projects are gone from the API, which no
		// longer sends these codes.
		it.each([
			['INVALID_VERSION_FORMAT', 400],
			['INVALID_VERSION_FOR_KEY_ENV', 400],
			['VERSION_REQUIRED', 400],
			['SYSTEM_PROJECT_LOCKED', 403],
			['SYSTEM_PROJECT_IMMUTABLE', 403],
			['INVALID_TRACK_FORMAT', 400],
			['VERSION_CONFLICT', 409],
		])(
			'has no typed class for %s (%i): a generic ApiError, exit code 3',
			async (code, status) => {
				mockFetchOnce(status, envelope(code));
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err.constructor).toBe(ApiError);
				expect(err.code).toBe(code);
				expect(errorToExitCode(err)).toBe(ExitCode.NETWORK_OR_API_ERROR);
			}
		);

		// The API answers PUBLISH_IN_PROGRESS with 409 on a publish and 503 on a
		// render, so one class with a fixed status would misreport one of them.
		it.each([409, 503])(
			'keeps PUBLISH_IN_PROGRESS (%i) a generic ApiError with the status the API sent',
			async (status) => {
				mockFetchOnce(status, envelope('PUBLISH_IN_PROGRESS'));
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err.constructor).toBe(ApiError);
				expect(err.code).toBe('PUBLISH_IN_PROGRESS');
				expect(err.httpStatus).toBe(status);
			}
		);

		it('a typed error built from the real envelope reaches its documented exit code', async () => {
			mockFetchOnce(403, envelope('NOT_A_MEMBER'));
			const err = await callAnyEndpoint().catch((e) => e);
			expect(errorToExitCode(err)).toBe(ExitCode.NOT_AUTHORIZED);
		});
	});

	describe('fallback for unmapped errors', () => {
		it('throws a generic ApiError carrying the code when the code is unknown', async () => {
			mockFetchOnce(500, envelope('INTERNAL_ERROR', 'An unexpected error occurred'));
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err.constructor).toBe(ApiError);
			expect(err.code).toBe('INTERNAL_ERROR');
			expect(err.httpStatus).toBe(500);
			expect(err.message).toBe('An unexpected error occurred');
		});

		it('appends validation issues to the detail', async () => {
			mockFetchOnce(400, {
				...envelope('VALIDATION_ERROR', 'Request validation failed'),
				issues: { name: ['Too short', 'Bad chars'], slug: ['Required'] },
			});
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err.code).toBe('VALIDATION_ERROR');
			expect(err.message).toBe(
				'Request validation failed: name: Too short, Bad chars; slug: Required'
			);
		});

		it('reads the Better Auth shape { code, message } (/api/auth/* routes)', async () => {
			mockFetchOnce(422, {
				code: 'USER_ALREADY_EXISTS',
				message: 'User already exists. Use another email.',
			});
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err.code).toBe('USER_ALREADY_EXISTS');
			expect(err.httpStatus).toBe(422);
			expect(err.message).toBe('User already exists. Use another email.');
		});

		it('ignores the nested { error: { code } } shape, which no route the CLI calls sends', async () => {
			mockFetchOnce(403, { error: { code: 'NOT_A_MEMBER', message: 'nested' } });
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err).not.toBeInstanceOf(NotAMemberError);
			expect(err.code).toBe('UNKNOWN');
		});

		it('uses a bare { message } body (e.g. an API Gateway error) as the message', async () => {
			mockFetchOnce(503, { message: 'Service Unavailable' });
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err.code).toBe('UNKNOWN');
			expect(err.httpStatus).toBe(503);
			expect(err.message).toBe('Service Unavailable');
		});

		it('throws a generic ApiError when the body is not JSON', async () => {
			mockFetchOnce(500, 'plain text body');
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err).toBeInstanceOf(ApiError);
			expect(err.httpStatus).toBe(500);
			expect(err.message).toMatch(/plain text body/);
		});

		describe('server text with control characters comes out on one clean line', () => {
			const cases: Array<[string, number, unknown, string]> = [
				[
					'the detail',
					500,
					envelope('INTERNAL_ERROR', 'Database\nunavailable\u001b[2J\u0007'),
					'Database unavailable [2J',
				],
				[
					'the issues',
					400,
					{
						...envelope('VALIDATION_ERROR', 'Invalid'),
						issues: { 'na\rme': ['Too\nshort'] },
					},
					'Invalid: na me: Too short',
				],
				['a detail-less code', 403, envelope('NOT_A\nMEMBER'), '403 NOT_A MEMBER'],
				['the Better Auth message', 422, { code: 'X', message: 'User\r\nexists' }, 'User exists'],
				['a bare { message }', 503, { message: 'Service\u001b]0;pwned\u0007' }, 'Service ]0;pwned'],
				['a non-JSON body', 502, '<html>\n<body>Bad\tGateway</body>\n</html>\n', '<html> <body>Bad Gateway</body> </html>'],
			];
			it.each(cases)('%s', async (_name, status, body, message) => {
				mockFetchOnce(status, body);
				const err = await callAnyEndpoint().catch((e) => e);
				expect(err).toBeInstanceOf(ApiError);
				expect(err.message).toBe(message);
			});
		});

		it('names the status when the body is empty', async () => {
			mockFetchOnce(502, '');
			const err = await callAnyEndpoint().catch((e) => e);
			expect(err.code).toBe('UNKNOWN');
			expect(err.message).toBe('HTTP 502');
		});
	});

	describe('real API responses (tests/fixtures/api-error-responses.json, captured from api-develop)', () => {
		it.each(realResponses.responses.map((r) => [r.name, r] as const))(
			'%s',
			async (_name, fixture) => {
				mockFetchOnce(fixture.status, fixture.body);
				// Sent with an API key: a 401 to a session is a session error
				// (tests/api-client-session-errors.test.ts), not the raw code.
				const err = await createApiClient('https://api.poli.page')
					.getMe(`Bearer ${testApiKey('live')}`)
					.catch((e) => e);
				expect(err).toBeInstanceOf(ApiError);
				expect(err.code).toBe(fixture.expectedCode);
				expect(err.httpStatus).toBe(fixture.status);
				expect(err.message).toBe(fixture.expectedMessage);
				expect(err.message).not.toMatch(/requestId/);
			}
		);
	});

	describe('network failure (fetch threw)', () => {
		it('wraps a fetch TypeError with a readable message exposing URL + cause', async () => {
			const cause = new Error('getaddrinfo ENOTFOUND api.poli.page');
			(cause as Error & { code?: string }).code = 'ENOTFOUND';
			const fetchErr = new TypeError('fetch failed', { cause });
			vi.stubGlobal('fetch', vi.fn().mockRejectedValue(fetchErr));

			const err = await callAnyEndpoint().catch((e) => e);
			expect(err).toBeInstanceOf(Error);
			expect(err.message).toMatch(/Cannot reach the API/i);
			expect(err.message).toMatch(/api\.poli\.page/);
			expect(err.message).toMatch(/ENOTFOUND/);
		});

		it('is a NetworkError, which exits 3 (cli-spec §1.2)', async () => {
			vi.stubGlobal(
				'fetch',
				vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: new Error('down') }))
			);

			const err = await callAnyEndpoint().catch((e) => e);
			expect(err).toBeInstanceOf(NetworkError);
			expect(errorToExitCode(err)).toBe(3);
		});

		it('still wraps when the cause has no code', async () => {
			const fetchErr = new TypeError('fetch failed', {
				cause: new Error('something low-level'),
			});
			vi.stubGlobal('fetch', vi.fn().mockRejectedValue(fetchErr));

			const err = await callAnyEndpoint().catch((e) => e);
			expect(err.message).toMatch(/Cannot reach the API/i);
			expect(err.message).toMatch(/something low-level/);
		});

		it('passes through non-fetch errors unchanged', async () => {
			const original = new Error('something else');
			vi.stubGlobal('fetch', vi.fn().mockRejectedValue(original));

			const err = await callAnyEndpoint().catch((e) => e);
			expect(err).toBe(original);
		});
	});
});
