/**
 * Centralised exit code values for `poli` commands.
 *
 * The semantics mirror cli-spec.md §1.2. Use these constants in command
 * handlers — never hardcode `process.exitCode = 1` in a new place.
 *
 * Special cases:
 *   - SUCCESS (0) is the default; `process.exitCode` does not need to be
 *     set explicitly when a command returns normally.
 *   - INCONSISTENT (1) is used for recoverable user errors where the
 *     current state already satisfies the request (e.g. already linked).
 */
export const ExitCode = {
	SUCCESS: 0,
	INCONSISTENT: 1,
	INVALID_USAGE: 2,
	NETWORK_OR_API_ERROR: 3,
	NOT_AUTHENTICATED: 4,
	NOT_AUTHORIZED: 5,
	INVALID_LOCAL_STATE: 6,
	/** A sync refused for files someone else changed, still unresolved. */
	CONFLICT: 7,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

/** Bad arguments or flags: exits with INVALID_USAGE through `errorToExitCode`. */
export class UsageError extends Error {
	readonly exitCode = ExitCode.INVALID_USAGE;
}

import {
	ApiError,
	NotAMemberError,
	OrgCancelledError,
	OrgDeletionScheduledError,
	AccountDeletionScheduledError,
	OrgPaymentGraceError,
	OrgPurgedError,
	OrgMigratingError,
	ThumbnailsNotAvailableError,
	DocumentNotFoundError,
	ProofNotAvailableError,
	DocumentGoneError,
	MissingOrgContextError,
	EnvironmentProtectedError,
	EnvironmentNotFoundError,
	UnsupportedFileTypeError,
	FileTooLargeError,
	ProjectTooLargeError,
	InsufficientRoleError,
	MissingApiKeyError,
	InvalidApiKeyError,
	ApiKeyExpiredError,
	ProjectOutOfScopeError,
	ProjectNotFoundError,
	ProjectRoleRequiredError,
	ProjectAccessRequiresProError,
} from './api-client.js';
import { ManifestValidationError } from './manifest.schema.js';

/**
 * Map a thrown value to a CLI exit code. Use this in command handlers'
 * catch blocks instead of hardcoding `process.exitCode = 1`.
 *
 * Honours an explicit `exitCode` property on the error if present (used
 * by sentinels like UsageError).
 */
export function errorToExitCode(err: unknown): ExitCodeValue {
	if (err && typeof err === 'object' && 'exitCode' in err) {
		const v = (err as { exitCode?: unknown }).exitCode;
		if (typeof v === 'number') return v as ExitCodeValue;
	}

	if (err instanceof Error) {
		// Auth-domain typed errors map to "not authorised" (insufficient role,
		// org in payment grace/cancelled/purged or scheduled for deletion, account
		// scheduled for deletion, protected environment).
		if (
			err instanceof InsufficientRoleError ||
			err instanceof EnvironmentProtectedError ||
			err instanceof NotAMemberError ||
			err instanceof OrgPaymentGraceError ||
			err instanceof OrgCancelledError ||
			err instanceof OrgDeletionScheduledError ||
			err instanceof AccountDeletionScheduledError ||
			err instanceof OrgPurgedError ||
			err instanceof ThumbnailsNotAvailableError ||
			err instanceof ProjectOutOfScopeError ||
			err instanceof ProjectRoleRequiredError ||
			err instanceof ProjectAccessRequiresProError
		) {
			return ExitCode.NOT_AUTHORIZED;
		}

		// Local state — manifest missing or invalid, project not linked, etc.
		if (
			err instanceof ManifestValidationError ||
			/isn't linked|not linked|poli link first|No poli-page\.json|Are you in a Poli Page project/i.test(
				err.message
			)
		) {
			return ExitCode.INVALID_LOCAL_STATE;
		}

		// Authentication needed: the API refused the key (typed), or the CLI
		// found no session or a malformed key locally (no API call was made).
		if (
			err instanceof MissingApiKeyError ||
			err instanceof InvalidApiKeyError ||
			err instanceof ApiKeyExpiredError ||
			(!(err instanceof ApiError) && /Not logged in|POLI_PAGE_API_KEY/i.test(err.message))
		) {
			return ExitCode.NOT_AUTHENTICATED;
		}

		// Invalid usage — bad args, format errors, validation failures.
		if (
			err instanceof MissingOrgContextError ||
			err instanceof DocumentNotFoundError ||
			err instanceof ProofNotAvailableError ||
			err instanceof ProjectNotFoundError ||
			err instanceof EnvironmentNotFoundError ||
			err instanceof UnsupportedFileTypeError ||
			err instanceof FileTooLargeError ||
			err instanceof ProjectTooLargeError ||
			/Template .+ not found|template not found|Missing <documentId>/i.test(err.message)
		) {
			return ExitCode.INVALID_USAGE;
		}

		// Network / API blanket — anything else from the API.
		if (err instanceof ApiError || err instanceof OrgMigratingError) {
			return ExitCode.NETWORK_OR_API_ERROR;
		}

		// Document gone is a transient API-level state; treat as API error
		// rather than user mistake.
		if (err instanceof DocumentGoneError) {
			return ExitCode.NETWORK_OR_API_ERROR;
		}
	}

	return ExitCode.INCONSISTENT;
}
