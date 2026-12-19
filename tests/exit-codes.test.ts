import { describe, it, expect } from 'vitest';
import { ExitCode, errorToExitCode } from '../src/exit-codes.js';
import {
	NotAMemberError,
	OrgCancelledError,
	OrgPaymentGraceError,
	OrgMigratingError,
	ThumbnailsNotAvailableError,
	DocumentNotFoundError,
	DocumentGoneError,
	ProofNotAvailableError,
	ApiError,
	EnvironmentProtectedError,
	EnvironmentNotFoundError,
	UnsupportedFileTypeError,
	InsufficientRoleError,
	MissingApiKeyError,
	InvalidApiKeyError,
	ApiKeyExpiredError,
	ProjectOutOfScopeError,
	DraftConflictError,
	ProjectNotFoundError,
	ProjectRoleRequiredError,
	ProjectAccessRequiresProError,
} from '../src/api-client.js';

describe('ExitCode constants (cli-spec §1.2)', () => {
	it('matches the spec table values', () => {
		expect(ExitCode.SUCCESS).toBe(0);
		expect(ExitCode.INCONSISTENT).toBe(1);
		expect(ExitCode.INVALID_USAGE).toBe(2);
		expect(ExitCode.NETWORK_OR_API_ERROR).toBe(3);
		expect(ExitCode.NOT_AUTHENTICATED).toBe(4);
		expect(ExitCode.NOT_AUTHORIZED).toBe(5);
		expect(ExitCode.INVALID_LOCAL_STATE).toBe(6);
	});

	it('values are unique', () => {
		const values = Object.values(ExitCode);
		const unique = new Set(values);
		expect(unique.size).toBe(values.length);
	});
});

describe('errorToExitCode', () => {
	it('honours an explicit exitCode on the error (sentinel pattern)', () => {
		const err = Object.assign(new Error('TTY required'), { exitCode: 2 });
		expect(errorToExitCode(err)).toBe(2);
	});

	it('returns NOT_AUTHORIZED (5) for NotAMemberError', () => {
		expect(errorToExitCode(new NotAMemberError('not member'))).toBe(ExitCode.NOT_AUTHORIZED);
	});

	it('returns NOT_AUTHORIZED (5) for OrgCancelledError', () => {
		expect(errorToExitCode(new OrgCancelledError('cancelled'))).toBe(ExitCode.NOT_AUTHORIZED);
	});

	it('returns NOT_AUTHORIZED (5) for OrgPaymentGraceError (same shape as cancelled)', () => {
		expect(errorToExitCode(new OrgPaymentGraceError('payment grace'))).toBe(
			ExitCode.NOT_AUTHORIZED
		);
	});

	it('returns NOT_AUTHORIZED (5) for ThumbnailsNotAvailableError (free tier)', () => {
		expect(errorToExitCode(new ThumbnailsNotAvailableError('paid only'))).toBe(
			ExitCode.NOT_AUTHORIZED
		);
	});

	it('returns NETWORK_OR_API_ERROR (3) for OrgMigratingError', () => {
		expect(errorToExitCode(new OrgMigratingError('migrating'))).toBe(
			ExitCode.NETWORK_OR_API_ERROR
		);
	});

	it('returns INVALID_USAGE (2) for DocumentGoneError, like a document not found', () => {
		expect(errorToExitCode(new DocumentGoneError('gone'))).toBe(ExitCode.INVALID_USAGE);
	});

	it('returns INVALID_USAGE (2) for DocumentNotFoundError', () => {
		expect(errorToExitCode(new DocumentNotFoundError('not found'))).toBe(
			ExitCode.INVALID_USAGE
		);
	});

	it('returns INVALID_USAGE (2) for ProofNotAvailableError', () => {
		expect(errorToExitCode(new ProofNotAvailableError('no proof'))).toBe(
			ExitCode.INVALID_USAGE
		);
	});

	it('returns NETWORK_OR_API_ERROR (3) when the proof cannot be signed', () => {
		expect(errorToExitCode(new ApiError('PROOF_SIGNING_UNAVAILABLE', 503, 'down'))).toBe(
			ExitCode.NETWORK_OR_API_ERROR
		);
	});

	it('returns INVALID_LOCAL_STATE (6) for "not linked" message', () => {
		expect(errorToExitCode(new Error("This folder isn't linked to a cloud project."))).toBe(
			ExitCode.INVALID_LOCAL_STATE
		);
	});

	it('returns NOT_AUTHENTICATED (4) for "Not logged in" message', () => {
		expect(
			errorToExitCode(new Error('Not logged in. Run `poli login` or set POLI_PAGE_API_KEY.'))
		).toBe(ExitCode.NOT_AUTHENTICATED);
	});

	it('returns NOT_AUTHORIZED (5) for EnvironmentProtectedError', () => {
		expect(errorToExitCode(new EnvironmentProtectedError('protected'))).toBe(
			ExitCode.NOT_AUTHORIZED
		);
	});

	it.each([
		['MissingApiKeyError', new MissingApiKeyError(), ExitCode.NOT_AUTHENTICATED],
		['InvalidApiKeyError', new InvalidApiKeyError(), ExitCode.NOT_AUTHENTICATED],
		['ApiKeyExpiredError', new ApiKeyExpiredError(), ExitCode.NOT_AUTHENTICATED],
		['ProjectOutOfScopeError', new ProjectOutOfScopeError(), ExitCode.NOT_AUTHORIZED],
		[
			'an untyped ApiError whose text names POLI_PAGE_API_KEY',
			new ApiError('UNAUTHORIZED', 401, 'Set POLI_PAGE_API_KEY'),
			ExitCode.NETWORK_OR_API_ERROR,
		],
		[
			'an untyped ApiError whose text says Not logged in',
			new ApiError('UNAUTHORIZED', 401, 'Not logged in'),
			ExitCode.NETWORK_OR_API_ERROR,
		],
	])('maps %s by its type, not its message text', (_name, err, exit) => {
		expect(errorToExitCode(err)).toBe(exit);
	});

	it('PROJECT_NOT_FOUND exits 2', () => {
		expect(errorToExitCode(new ProjectNotFoundError())).toBe(ExitCode.INVALID_USAGE);
	});

	it('PROJECT_ROLE_REQUIRED and PROJECT_ACCESS_REQUIRES_PRO exit 5', () => {
		expect(errorToExitCode(new ProjectRoleRequiredError())).toBe(ExitCode.NOT_AUTHORIZED);
		expect(errorToExitCode(new ProjectAccessRequiresProError())).toBe(ExitCode.NOT_AUTHORIZED);
	});

	it('returns NOT_AUTHORIZED (5) for InsufficientRoleError', () => {
		expect(errorToExitCode(new InsufficientRoleError('403 INSUFFICIENT_ROLE'))).toBe(
			ExitCode.NOT_AUTHORIZED
		);
	});

	it('returns INVALID_USAGE (2) for EnvironmentNotFoundError and UnsupportedFileTypeError', () => {
		expect(errorToExitCode(new EnvironmentNotFoundError('no such environment'))).toBe(
			ExitCode.INVALID_USAGE
		);
		expect(errorToExitCode(new UnsupportedFileTypeError('unsupported'))).toBe(
			ExitCode.INVALID_USAGE
		);
	});

	it('returns NETWORK_OR_API_ERROR (3) for generic ApiError', () => {
		expect(errorToExitCode(new ApiError('UNKNOWN', 500, 'oops'))).toBe(
			ExitCode.NETWORK_OR_API_ERROR
		);
	});

	it('returns INCONSISTENT (1) for unrecognised plain Error', () => {
		expect(errorToExitCode(new Error('something weird'))).toBe(ExitCode.INCONSISTENT);
	});

	it('returns INCONSISTENT (1) for non-Error throws', () => {
		expect(errorToExitCode('a string')).toBe(ExitCode.INCONSISTENT);
		expect(errorToExitCode(42)).toBe(ExitCode.INCONSISTENT);
	});

	it('errorToExitCode maps DraftConflictError to 7', () => {
		const err = new DraftConflictError('conflict', undefined, {
			error: 'DRAFT_CONFLICT',
			conflicts: [{ path: 'a.html', remoteSha256: null }],
		});
		expect(ExitCode.CONFLICT).toBe(7);
		expect(errorToExitCode(err)).toBe(7);
	});
});
