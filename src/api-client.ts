import type { UserInfo } from './credentials.js';
import { apiOrigin, assertTrustedApiOrigin } from './api-origin.js';
import { oneLine } from './output.js';

export class ApiError extends Error {
	/** The parsed response body of an error answer, kept as received (never trusted). */
	body: unknown;

	constructor(
		public readonly code: string,
		public readonly httpStatus: number,
		message: string,
		public readonly retryAfter?: number,
		body?: unknown
	) {
		super(message);
		this.name = new.target.name;
		this.body = body;
	}
}

/**
 * The API could not be reached at all (DNS, refused connection, dropped
 * socket): no answer, so not an `ApiError`. Exits 3 (cli-spec §1.2).
 */
export class NetworkError extends Error {
	readonly exitCode = 3;
}

export class QuotaExceededError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('QUOTA_EXCEEDED', 429, message, retryAfter);
	}
}
export class OverageCapError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('OVERAGE_CAP_EXCEEDED', 429, message, retryAfter);
	}
}
export class OrgPaymentGraceError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('ORGANIZATION_PAYMENT_GRACE', 403, message, retryAfter);
	}
}
export class OrgCancelledError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('ORGANIZATION_CANCELLED', 403, message, retryAfter);
	}
}
export class OrgPurgedError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('ORGANIZATION_PURGED', 410, message, retryAfter);
	}
}
export class OrgMigratingError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('ORGANIZATION_MIGRATING', 503, message, retryAfter);
	}
}
export class MissingOrgContextError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('MISSING_ORG_CONTEXT', 400, message, retryAfter);
	}
}
export class NotAMemberError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('NOT_A_MEMBER', 403, message, retryAfter);
	}
}
export class ThumbnailsNotAvailableError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('THUMBNAILS_NOT_AVAILABLE', 403, message, retryAfter);
	}
}
export class DocumentNotFoundError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('DOCUMENT_NOT_FOUND', 404, message, retryAfter);
	}
}
/** `404 PROOF_NOT_AVAILABLE`: a document generated before hashes were recorded. */
export class ProofNotAvailableError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('PROOF_NOT_AVAILABLE', 404, message, retryAfter);
	}
}
export class DocumentGoneError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('DOCUMENT_GONE', 410, message, retryAfter);
	}
}
export class EnvironmentProtectedError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('ENVIRONMENT_PROTECTED', 403, message, retryAfter);
	}
}
export class EnvironmentNotFoundError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('ENVIRONMENT_NOT_FOUND', 404, message, retryAfter);
	}
}
export class UnsupportedFileTypeError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('UNSUPPORTED_FILE_TYPE', 400, message, retryAfter);
	}
}
/** `400 FILE_TOO_LARGE`: a file over the 10 MiB per-file cap (ADR-020 §3). The API's message names the path. */
export class FileTooLargeError extends ApiError {
	constructor(message: string, retryAfter?: number, body?: unknown) {
		super('FILE_TOO_LARGE', 400, message, retryAfter, body);
	}
}

function mebibytes(bytes: number): string {
	return `${Math.ceil(bytes / (1024 * 1024))} MiB`;
}

/** `400 PROJECT_TOO_LARGE`: the write would take the project past its tier's cap (ADR-020 §4). */
export class ProjectTooLargeError extends ApiError {
	constructor(message: string, retryAfter?: number, body?: unknown) {
		const { totalBytes, maxBytes } = (body ?? {}) as { totalBytes?: unknown; maxBytes?: unknown };
		super(
			'PROJECT_TOO_LARGE',
			400,
			typeof totalBytes === 'number' && typeof maxBytes === 'number'
				? `This project would be ${mebibytes(totalBytes)}, over the ${mebibytes(maxBytes)} your plan allows. Remove or shrink files, or leave them out with .gitignore.`
				: message,
			retryAfter,
			body
		);
	}
}

export class InsufficientRoleError extends ApiError {
	constructor(message: string, retryAfter?: number) {
		super('INSUFFICIENT_ROLE', 403, message, retryAfter);
	}
}
// API key errors (cli-spec §1.2). The message is always the spec's actionable
// text: the constructors ignore the message argument (the registry passes the
// server's detail, which is dropped), so build them with no argument and do
// not rely on rewording one; command error handlers print the text as is.
export const API_KEY_MESSAGES = {
	MISSING_API_KEY:
		'Not authenticated: your session has expired or no API key was sent. Run `poli login`, or set POLI_PAGE_API_KEY to a key created in the dashboard (API keys).',
	INVALID_API_KEY:
		'This API key is not valid: it is unknown or was revoked, its environment was deleted, or its service account was disabled or deleted. Create a new one in the dashboard (API keys) and update POLI_PAGE_API_KEY.',
	API_KEY_EXPIRED:
		'Your API key has expired. Create a new one in the dashboard (API keys) and update POLI_PAGE_API_KEY.',
	PROJECT_OUT_OF_SCOPE:
		'This API key is restricted to other projects. Use a key that includes this project, or create one in the dashboard (API keys).',
} as const;

export class MissingApiKeyError extends ApiError {
	constructor(_message?: string, retryAfter?: number) {
		super('MISSING_API_KEY', 401, API_KEY_MESSAGES.MISSING_API_KEY, retryAfter);
	}
}
export class InvalidApiKeyError extends ApiError {
	constructor(_message?: string, retryAfter?: number) {
		super('INVALID_API_KEY', 401, API_KEY_MESSAGES.INVALID_API_KEY, retryAfter);
	}
}
export class ApiKeyExpiredError extends ApiError {
	constructor(_message?: string, retryAfter?: number) {
		super('API_KEY_EXPIRED', 401, API_KEY_MESSAGES.API_KEY_EXPIRED, retryAfter);
	}
}
export class ProjectOutOfScopeError extends ApiError {
	constructor(_message?: string, retryAfter?: number) {
		super('PROJECT_OUT_OF_SCOPE', 403, API_KEY_MESSAGES.PROJECT_OUT_OF_SCOPE, retryAfter);
	}
}

// Session errors (cli-spec §2, Session errors; api-spec §3.1.7, §3.1.8).
export const SESSION_MESSAGES = {
	SESSION_ENDED: 'Your session has ended (expired or revoked). Run `poli login`.',
	DEVICE_SESSION_NOT_ALLOWED: (dashboardUrl: string | null): string =>
		dashboardUrl
			? `This action needs the dashboard: ${dashboardUrl}`
			: 'This action needs the dashboard.',
} as const;

/**
 * The API refused the `poli login` session it was sent: it expired, or was
 * revoked (`401 SESSION_EXPIRED`, `UNAUTHORIZED`, or `MISSING_API_KEY` on
 * `/v1/*`). The stored token is deleted before this is thrown. Exits 4.
 */
export class SessionEndedError extends ApiError {
	readonly exitCode = 4;

	constructor(code: string, retryAfter?: number, body?: unknown) {
		super(code, 401, SESSION_MESSAGES.SESSION_ENDED, retryAfter, body);
	}
}

/**
 * `403 DEVICE_SESSION_NOT_ALLOWED`: a device session (the CLI's) cannot use
 * this route; the user goes to the dashboard. Exits 4.
 */
export class DeviceSessionNotAllowedError extends ApiError {
	readonly exitCode = 4;
	/** The body's `dashboardUrl`, kept only when it is an http(s) URL (the body is untrusted). */
	readonly dashboardUrl: string | null;

	constructor(_message?: string, retryAfter?: number, body?: unknown) {
		const dashboardUrl = httpUrl((body as { dashboardUrl?: unknown } | null | undefined)?.dashboardUrl);
		super(
			'DEVICE_SESSION_NOT_ALLOWED',
			403,
			SESSION_MESSAGES.DEVICE_SESSION_NOT_ALLOWED(dashboardUrl),
			retryAfter,
			body
		);
		this.dashboardUrl = dashboardUrl;
	}
}

/**
 * `value` as given, when it is an http(s) URL, else `null`. It is printed as
 * the server wrote it (no slash added), so one with a control character (a
 * terminal escape), a format character (a bidi override) or a space is refused: the URL parser would hide those.
 */
function httpUrl(value: unknown): string | null {
	if (typeof value !== 'string' || /[\s\p{Cc}\p{Cf}]/u.test(value)) return null;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' || url.protocol === 'http:' ? value : null;
	} catch {
		return null;
	}
}

// Deletion errors (cli-spec §1.2; api-spec §15bis.12). The API sends `403` on
// a session call and `401` on an API key, so these classes keep the status of
// the answer. Like the API key errors, the message is always the spec's
// actionable text; the server's detail is dropped.
export const DELETION_MESSAGES = {
	ORGANIZATION_DELETION_SCHEDULED:
		'This organization is scheduled for deletion: until then it is read-only, and its API keys are refused. An owner can cancel the deletion in the dashboard (organization settings).',
	ACCOUNT_DELETION_SCHEDULED:
		'Your account is scheduled for deletion: until then, Poli Page refuses your session and your personal API keys. Sign in to the dashboard to cancel the deletion.',
} as const;

/**
 * `ORGANIZATION_DELETION_SCHEDULED`: `403` on a session write, `401` on every
 * API key of the org. Neither ends the session nor means the key is invalid. Exits 5.
 */
export class OrgDeletionScheduledError extends ApiError {
	constructor(_message?: string, retryAfter?: number, body?: unknown, httpStatus = 403) {
		super(
			'ORGANIZATION_DELETION_SCHEDULED',
			httpStatus,
			DELETION_MESSAGES.ORGANIZATION_DELETION_SCHEDULED,
			retryAfter,
			body
		);
	}
}

/**
 * `ACCOUNT_DELETION_SCHEDULED`: `403` on a session call, `401` on the user's
 * personal API keys. Exits 5.
 */
export class AccountDeletionScheduledError extends ApiError {
	constructor(_message?: string, retryAfter?: number, body?: unknown, httpStatus = 403) {
		super(
			'ACCOUNT_DELETION_SCHEDULED',
			httpStatus,
			DELETION_MESSAGES.ACCOUNT_DELETION_SCHEDULED,
			retryAfter,
			body
		);
	}
}

/** A project role, lowest first (project access design: viewer < developer < maintainer). */
export type ProjectRole = 'viewer' | 'developer' | 'maintainer';
export type ProjectAccess = 'open' | 'restricted';

const PROJECT_ROLES: readonly string[] = ['viewer', 'developer', 'maintainer'];

// Project access errors (cli-spec §1.2). Like the API key errors, the message
// is always the spec's actionable text; the server's detail is dropped.
export const PROJECT_ACCESS_MESSAGES = {
	PROJECT_NOT_FOUND:
		'Project not found: it does not exist in this organization, or it is restricted and you have no access to it. Check the project slug, or ask an owner or admin of the organization for access. In a linked folder whose project is gone, run `poli unlink`, then `poli link`.',
	PROJECT_ROLE_REQUIRED: (requiredRole: ProjectRole | null): string =>
		requiredRole
			? `Your role on this project is too low: this needs the ${requiredRole} role. Ask a maintainer of the project, or an owner or admin of the organization, to grant it to you.`
			: 'Your role on this project is too low for this action. Ask a maintainer of the project, or an owner or admin of the organization, to grant it to you.',
	PROJECT_ACCESS_REQUIRES_PRO:
		'Restricting a project needs the Pro plan or above. Run `poli link` without `--access restricted` or `--team`, or upgrade the organization in the dashboard (Billing).',
} as const;

/** `404 PROJECT_NOT_FOUND`: no such project, or a restricted one the caller cannot access. Exits 2. */
export class ProjectNotFoundError extends ApiError {
	constructor(_message?: string, retryAfter?: number, body?: unknown) {
		super('PROJECT_NOT_FOUND', 404, PROJECT_ACCESS_MESSAGES.PROJECT_NOT_FOUND, retryAfter, body);
	}
}

/** `403 PROJECT_ROLE_REQUIRED`: the caller's role on the project is below the action's. Exits 5. */
export class ProjectRoleRequiredError extends ApiError {
	/** The body's `requiredRole`, kept only when it is a known role (the body is untrusted). */
	readonly requiredRole: ProjectRole | null;

	constructor(_message?: string, retryAfter?: number, body?: unknown) {
		const raw = (body as { requiredRole?: unknown } | null | undefined)?.requiredRole;
		const requiredRole =
			typeof raw === 'string' && PROJECT_ROLES.includes(raw) ? (raw as ProjectRole) : null;
		super(
			'PROJECT_ROLE_REQUIRED',
			403,
			PROJECT_ACCESS_MESSAGES.PROJECT_ROLE_REQUIRED(requiredRole),
			retryAfter,
			body
		);
		this.requiredRole = requiredRole;
	}
}

/** `403 PROJECT_ACCESS_REQUIRES_PRO`: restricting a project needs Pro and above. Exits 5. */
export class ProjectAccessRequiresProError extends ApiError {
	constructor(_message?: string, retryAfter?: number, body?: unknown) {
		super(
			'PROJECT_ACCESS_REQUIRES_PRO',
			403,
			PROJECT_ACCESS_MESSAGES.PROJECT_ACCESS_REQUIRES_PRO,
			retryAfter,
			body
		);
	}
}

const HEX64 = /^[0-9a-f]{64}$/;

export interface DraftConflict {
	path: string;
	/** The cloud's current hash of the file, or `null` when it no longer exists there. */
	remoteSha256: string | null;
}

/**
 * `409 DRAFT_CONFLICT`: the sync touched files someone else changed since
 * their base. Nothing was written. Exits 7.
 */
export class DraftConflictError extends ApiError {
	readonly exitCode = 7;
	readonly conflicts: DraftConflict[];

	constructor(message: string, retryAfter?: number, body?: unknown) {
		super('DRAFT_CONFLICT', 409, message, retryAfter, body);
		const raw = (body as { conflicts?: unknown } | null | undefined)?.conflicts;
		if (!Array.isArray(raw)) throw unexpectedAnswer('the draft conflict list');
		this.conflicts = raw.map((item) => {
			const c = item as { path?: unknown; remoteSha256?: unknown } | null;
			if (
				typeof c !== 'object' ||
				c === null ||
				typeof c.path !== 'string' ||
				!(c.remoteSha256 === null || (typeof c.remoteSha256 === 'string' && HEX64.test(c.remoteSha256)))
			) {
				throw unexpectedAnswer('the draft conflict list');
			}
			return { path: c.path, remoteSha256: c.remoteSha256 };
		});
	}
}

/** A well-formed status but a body the CLI cannot trust; never quotes the body. */
function unexpectedAnswer(what: string): ApiError {
	return new ApiError('INVALID_RESPONSE', 502, `The API answered with unexpected data for ${what}.`);
}

// No class for PUBLISH_IN_PROGRESS: the API sends it as 409 on a publish and
// 503 on a render, and a registry class carries one fixed status.

/**
 * A typed error class. `httpStatus` is the answer's status, for the classes
 * whose code the API sends with more than one; the others carry a fixed one.
 */
type TypedErrorCtor = new (
	message: string,
	retryAfter?: number,
	body?: unknown,
	httpStatus?: number
) => ApiError;

const TYPED_ERROR_REGISTRY: Record<string, TypedErrorCtor> = {
	QUOTA_EXCEEDED: QuotaExceededError,
	OVERAGE_CAP_EXCEEDED: OverageCapError,
	ORGANIZATION_PAYMENT_GRACE: OrgPaymentGraceError,
	ORGANIZATION_CANCELLED: OrgCancelledError,
	ORGANIZATION_DELETION_SCHEDULED: OrgDeletionScheduledError,
	ACCOUNT_DELETION_SCHEDULED: AccountDeletionScheduledError,
	ORGANIZATION_PURGED: OrgPurgedError,
	ORGANIZATION_MIGRATING: OrgMigratingError,
	MISSING_ORG_CONTEXT: MissingOrgContextError,
	NOT_A_MEMBER: NotAMemberError,
	THUMBNAILS_NOT_AVAILABLE: ThumbnailsNotAvailableError,
	DOCUMENT_NOT_FOUND: DocumentNotFoundError,
	DOCUMENT_GONE: DocumentGoneError,
	PROOF_NOT_AVAILABLE: ProofNotAvailableError,
	ENVIRONMENT_PROTECTED: EnvironmentProtectedError,
	ENVIRONMENT_NOT_FOUND: EnvironmentNotFoundError,
	UNSUPPORTED_FILE_TYPE: UnsupportedFileTypeError,
	FILE_TOO_LARGE: FileTooLargeError,
	PROJECT_TOO_LARGE: ProjectTooLargeError,
	INSUFFICIENT_ROLE: InsufficientRoleError,
	MISSING_API_KEY: MissingApiKeyError,
	INVALID_API_KEY: InvalidApiKeyError,
	API_KEY_EXPIRED: ApiKeyExpiredError,
	PROJECT_OUT_OF_SCOPE: ProjectOutOfScopeError,
	DRAFT_CONFLICT: DraftConflictError,
	PROJECT_NOT_FOUND: ProjectNotFoundError,
	PROJECT_ROLE_REQUIRED: ProjectRoleRequiredError,
	PROJECT_ACCESS_REQUIRES_PRO: ProjectAccessRequiresProError,
	DEVICE_SESSION_NOT_ALLOWED: DeviceSessionNotAllowedError,
};

export interface DeviceRequestResult {
	deviceCode: string;
	userCode: string;
	verificationUrl: string;
	expiresIn: number;
	interval: number;
}

export interface DevicePollResult {
	status: 'authorization_pending' | 'confirmed' | 'expired';
	sessionToken?: string;
	user?: UserInfo;
}

export interface ThumbnailResult {
	page: number;
	width: number;
	height: number;
	contentType: string;
	data: string; // base64
}

export interface DocumentThumbnailOptions {
	/** Short side of every page in px, whatever its orientation. */
	shortSide?: number;
	format?: 'png' | 'jpeg';
	quality?: number;
	pages?: number[];
}

export interface DocumentPreviewResult {
	html: string;
	pageCount: number;
}

/** A preview answer: the HTML body, and its page count from `X-Document-Page-Count` (0 when absent). */
async function readPreviewHtml(response: Response): Promise<DocumentPreviewResult> {
	const html = await response.text();
	const pageCount = Number.parseInt(response.headers.get('X-Document-Page-Count') ?? '', 10);
	return { html, pageCount: Number.isFinite(pageCount) ? pageCount : 0 };
}

/**
 * One project file on the wire (draft sync and publish). The API decodes
 * `content` by `encoding` only, never by the path's extension.
 */
export interface ProjectFileEntry {
	path: string;
	encoding: 'utf8' | 'base64';
	content: string;
	/** The hash the CLI last saw on the cloud; `null` = the file was absent. Omitted = unconditional. */
	baseSha256?: string | null;
}

export interface PatchFilesBody {
	added: ProjectFileEntry[];
	modified: ProjectFileEntry[];
	/** A path is an unconditional delete; the object form carries the base the CLI last saw. */
	deleted: Array<string | { path: string; baseSha256: string | null }>;
	/** The prepared upload whose `files` this sync commits (api-spec §8.5, "Staged files"). */
	uploadId?: string;
	files?: Array<{ path: string; sha256: string; baseSha256?: string | null }>;
}

/** A file of a publish taken from a staged upload, or from the draft when its hash is the draft's. */
export interface StagedFileEntry {
	path: string;
	sha256: string;
}

/** `POST /v1/projects/:project/publish` body: the whole local project. */
export interface PublishBody {
	environment: string;
	message?: string;
	files: Array<ProjectFileEntry | StagedFileEntry>;
	/** Required when an entry is staged (api-spec §9.1). */
	uploadId?: string;
}

/** Where a staged upload goes (api-spec §8.15). */
export type UploadTarget = { kind: 'draft' } | { kind: 'publish'; environment: string };

/** A file declared at prepare: its path, and the SHA-256 (hex) and size of its bytes. */
export interface DeclaredFile {
	path: string;
	sha256: string;
	size: number;
}

/** A presigned `PUT` of one staged file, with the headers it must be sent with. Never log the URL. */
export interface UploadUrl {
	path: string;
	url: string;
	headers: Record<string, string>;
}

/** A prepared upload: a `PUT` per file to send, and the paths a publish takes from the draft. */
export interface PreparedUpload {
	uploadId: string;
	files: UploadUrl[];
	reused: string[];
}

export interface PublishResult {
	environment: string;
	project: string;
	publishedAt: string;
	/** `sha256-v2:<64 hex>`, or `sha256:<64 hex>` for a publish before ADR-020. */
	bundleHash: string;
	logId: string;
	fileCount: number;
	totalBytes: number;
}

export interface EnvironmentInfo {
	name: string;
	kind: 'sandbox' | 'standard';
	protected: boolean;
	readOnly: boolean;
	createdAt: string;
	projectCount: number;
}

/** One publish attempt in a project's publish log (api-spec §9.3). */
export interface PublishLogEntry {
	id: string;
	status: 'in-progress' | 'succeeded' | 'failed';
	errorCode: string | null;
	startedAt: string;
	publishedAt: string | null;
	author: { type: 'user' | 'service-key'; id: string; displayName: string };
	message: string | null;
	/** `sha256-v2:<64 hex>`, or `sha256:<64 hex>` for a publish before ADR-020. */
	bundleHash: string;
	fileCount: number;
	totalBytes: number;
}

/** A project's state in one environment of its organization (api-spec §9.3). */
export interface ProjectEnvironmentState {
	environment: string;
	kind: 'sandbox' | 'standard';
	protected: boolean;
	readOnly: boolean;
	published: boolean;
	/** The newest attempt of any status, so a failed one shows here too. */
	lastPublish: PublishLogEntry | null;
}

export interface PatchFilesResult {
	syncedAt: string;
	/** The cloud's hash of every file this sync wrote. */
	files: Array<{ path: string; sha256: string }>;
}

/** One file of the cloud draft, with a short-lived presigned download URL. */
export interface DraftFile {
	path: string;
	size: number;
	sha256: string;
	/** Presigned: never log or print it. */
	url: string;
	expiresAt: string;
}

/** The API's cap on one project file (`FILE_TOO_LARGE`, ADR-020 §3). */
const MAX_DRAFT_FILE_BYTES = 10 * 1024 * 1024;

export interface DocumentDescriptor {
	documentId: string;
	organizationId: string;
	projectId: string | null;
	projectSlug: string | null;
	templateId: string | null;
	templateSlug: string | null;
	/** The name of the environment the document was rendered in. */
	environment: string;
	apiKeyId: string | null;
	createdAt: string;
	pageCount: number;
	sizeBytes: number;
	format: string;
	orientation: string | null;
	locale: string | null;
	metadata: Record<string, unknown>;
	presignedPdfUrl: string;
	/** The presigned URL's expiry (15 minutes at most, or `deleteAfter` when sooner), not the document's. */
	expiresAt: string;
	/** Whether the document expires (api-spec §12.1). Absent from an API older than document expiry. */
	storage?: 'ephemeral' | 'permanent';
	/** When an ephemeral document is deleted for good; `null` for a permanent one. */
	deleteAfter?: string | null;
}

export type DocumentState = 'available' | 'deleted' | 'expired';

/** The payload the proof's JWS signs (api-spec §12.7). */
export interface DocumentProof {
	iss: string;
	iat: number;
	type: string;
	version: number;
	document: {
		id: string;
		organizationId: string;
		projectId: string | null;
		projectSlug: string | null;
		templateSlug: string | null;
		environment: string;
		createdAt: string;
		pageCount: number;
		sizeBytes: number;
		format: string;
		state: DocumentState;
	};
	hashes: {
		pdfSha256: string;
		dataSha256: string | null;
		bundleHash: string | null;
	};
	engineVersion: string | null;
}

/** Result of `GET /v1/documents/:id/proof`. */
export interface DocumentProofResult {
	proof: DocumentProof;
	/** Compact JWS (ES256) whose payload is `proof`. */
	jws: string;
}

/** One document of `POST /v1/integrity/verify`: its PDF has the hash that was sent. */
export interface IntegrityMatch {
	documentId: string;
	projectSlug: string | null;
	templateSlug: string | null;
	environment: string;
	createdAt: string;
	state: DocumentState;
}

/** Something a render did that its PDF alone does not show (api-spec §11.3). */
export interface RenderDiagnostic {
	kind: 'clipped' | 'missing-asset' | 'dropped-font';
	message: string;
	elementId?: string;
	path?: string;
}

/**
 * Result of `POST /v1/render`: the stored document's descriptor plus the
 * render's diagnostics, which are not stored with the document, so
 * `GET /v1/documents/:id` does not return them (api-spec §11.3).
 */
export type RenderResult = DocumentDescriptor & { diagnostics: RenderDiagnostic[] };

export interface MeResponse {
	auth: {
		mode: 'session' | 'api-key';
		/** `null` for a session. Only a `service` key can publish. */
		keyType: 'standard' | 'service' | null;
		/** The name of the key's environment; `null` for a session. */
		environment: string | null;
		/** The member's role (session), the service key's role, `null` for a standard key. */
		role: 'owner' | 'admin' | 'developer' | null;
	};
	user: {
		id: string;
		email: string;
		name: string;
		username: string;
	} | null;
	key: {
		id: string;
		name: string;
		prefix: string;
		preview: string;
		createdAt: string;
		lastUsedAt: string | null;
	} | null;
	org: {
		id: string;
		slug: string;
		name: string;
		tier: string;
		lifecycleStatus: string;
	} | null;
}

/** `GET /api/organizations/:orgId`: the fields the CLI reads. */
export interface OrganizationDetail {
	id: string;
	name: string;
	slug: string;
	/** The locale a render falls back to; absent from an API that predates it. */
	defaultLocale?: string | null;
}

export interface ProjectSummary {
	id: string;
	name: string;
	slug: string;
	access?: ProjectAccess;
	role?: ProjectRole;
}

export interface TeamSummary {
	id: string;
	name: string;
	slug: string;
	isMember: boolean;
}

export interface ApiClient {
	signIn(email: string, password: string): Promise<{ user: UserInfo; session: string }>;
	signUp(
		email: string,
		password: string,
		name: string
	): Promise<{ user: UserInfo; session: string }>;
	deviceRequest(): Promise<DeviceRequestResult>;
	devicePoll(deviceCode: string): Promise<DevicePollResult>;
	/** `POST /api/auth/sign-out`: revokes the session server-side. */
	signOut(session: string): Promise<void>;
	getOrganizations(session: string): Promise<Array<{ id: string; name: string; slug: string }>>;
	/** `GET /api/organizations/:orgId`: one organization, with its default locale. */
	getOrganization(session: string, orgId: string): Promise<OrganizationDetail>;
	/**
	 * The projects the caller can see. `access` and `role` are absent from an
	 * API older than project-level access.
	 */
	listProjects(session: string, orgId: string): Promise<ProjectSummary[]>;
	/** `GET …/teams`: the organization's teams; `isMember` says whether the caller is in one. */
	listTeams(session: string, orgId: string): Promise<TeamSummary[]>;
	/** The payload may carry `access` and `teamId` (project access at creation). */
	createProject(
		session: string,
		orgId: string,
		payload: Record<string, unknown>
	): Promise<{ id: string; access?: ProjectAccess }>;
	patchFiles(
		session: string,
		orgId: string,
		projectId: string,
		body: PatchFilesBody
	): Promise<PatchFilesResult>;
	/** `GET …/projects/:id/files`: the draft's files with presigned download URLs. */
	listDraftFiles(session: string, orgId: string, projectId: string): Promise<DraftFile[]>;
	/** `POST /api/organizations/:orgId/projects/:projectId/uploads` with the draft target (api-spec §8.15). */
	prepareDraftUpload(
		session: string,
		orgId: string,
		projectId: string,
		files: DeclaredFile[]
	): Promise<PreparedUpload>;
	/** `POST /v1/projects/:project/uploads`: the prepare of a publish, with a session or a service key. */
	preparePublishUpload(
		authorization: string,
		orgIdHeader: string | undefined,
		project: string,
		environment: string,
		files: DeclaredFile[]
	): Promise<PreparedUpload>;
	listEnvironments(authorization: string, orgId: string): Promise<EnvironmentInfo[]>;
	getProjectEnvironments(
		session: string,
		orgId: string,
		projectId: string
	): Promise<ProjectEnvironmentState[]>;
	/**
	 * Deletes the environment's copy of the project (its documents are kept);
	 * session only, maintainer role on the project. Answers `204`.
	 */
	removeProjectFromEnvironment(
		session: string,
		orgId: string,
		projectId: string,
		environment: string
	): Promise<void>;
	/** `orgIdHeader` is the session's organization; an API key carries its own. */
	publish(
		authorization: string,
		orgIdHeader: string | undefined,
		project: string,
		body: PublishBody
	): Promise<PublishResult>;
	render(
		authorization: string,
		orgIdHeader: string | undefined,
		payload: Record<string, unknown>
	): Promise<RenderResult>;
	/**
	 * `POST /v1/render/draft`: renders the project's draft and answers the
	 * PDF bytes. Session only (an API key gets `403 DRAFT_REQUIRES_SESSION`);
	 * nothing is stored or counted, and no page count comes back.
	 */
	renderDraft(
		authorization: string,
		orgIdHeader: string,
		payload: Record<string, unknown>
	): Promise<Buffer>;
	/**
	 * `POST /v1/preview`: the preview-mode HTML of a template as published in
	 * an environment, with the body of `POST /v1/render`. Key or session;
	 * nothing is stored or counted (api-spec §11.16, G5).
	 */
	previewTemplate(
		authorization: string,
		orgIdHeader: string | undefined,
		payload: Record<string, unknown>
	): Promise<DocumentPreviewResult>;
	getMe(authorization: string, orgIdHeader?: string): Promise<MeResponse>;
	// `renderThumbnails` was retired with `/v1/render/thumbnails` (api-spec §11.4).
	// Thumbnails now come from a stored document via `documentThumbnails`.
	getDocument(
		authorization: string,
		orgIdHeader: string | undefined,
		id: string
	): Promise<DocumentDescriptor>;
	deleteDocument(
		authorization: string,
		orgIdHeader: string | undefined,
		id: string
	): Promise<void>;
	documentThumbnails(
		authorization: string,
		orgIdHeader: string | undefined,
		id: string,
		options: DocumentThumbnailOptions
	): Promise<ThumbnailResult[]>;
	documentPreview(
		authorization: string,
		orgIdHeader: string | undefined,
		id: string
	): Promise<DocumentPreviewResult>;
	/**
	 * `GET /v1/documents/:id/proof`: the integrity proof and its JWS. It answers
	 * for a deleted or expired document too.
	 */
	documentProof(
		authorization: string,
		orgIdHeader: string | undefined,
		id: string
	): Promise<DocumentProofResult>;
	/**
	 * `POST /v1/integrity/verify`: the documents the caller can read whose PDF
	 * has this SHA-256 (64 lowercase hex characters). None for an unknown hash.
	 */
	verifyIntegrity(
		authorization: string,
		orgIdHeader: string | undefined,
		sha256: string
	): Promise<IntegrityMatch[]>;
}

export function createApiClient(baseUrl?: string): ApiClient {
	const origin = baseUrl === undefined ? apiOrigin() : assertTrustedApiOrigin(baseUrl);

	async function request(path: string, options: RequestInit = {}): Promise<Response> {
		const fullUrl = new URL(path, origin).href;
		let response: Response;
		try {
			response = await fetch(fullUrl, {
				...options,
				headers: {
					'Content-Type': 'application/json',
					Origin: origin,
					...options.headers,
				},
				// A 307/308 would re-send the body (project files, the password)
				// to wherever the API points it.
				redirect: 'error',
			});
		} catch (err) {
			// Node's fetch surfaces low-level network failures as
			// `TypeError: fetch failed`, hiding the real cause. Unwrap so the
			// CLI prints something actionable (which host failed to resolve,
			// which port refused the connection, …).
			if (err instanceof TypeError && err.message === 'fetch failed') {
				throw new NetworkError(formatNetworkError(fullUrl, err));
			}
			throw err;
		}
		if (!response.ok) {
			const error = await buildApiError(response);
			const session = sessionSent(options.headers);
			if (session !== undefined && endsSession(error, path)) {
				await forgetEndedSession(origin, session);
				throw new SessionEndedError(error.code, error.retryAfter, error.body);
			}
			throw error;
		}
		return response;
	}

	/** `value` encoded as one path segment; `label` names it in the error. */
	function idSegment(value: string, label: string): string {
		// encodeURIComponent leaves the dot segments as they are, and the URL
		// parser would resolve them against the path.
		if (value === '.' || value === '..') {
			throw new Error(`Invalid ${label} ID.`);
		}
		return encodeURIComponent(value);
	}

	return {
		async signIn(email, password) {
			const response = await request('/api/auth/sign-in/email', {
				method: 'POST',
				body: JSON.stringify({ email, password }),
			});
			const data = (await response.json()) as { user: UserInfo; token: string };
			return { user: data.user, session: data.token };
		},

		async signUp(email, password, name) {
			const response = await request('/api/auth/sign-up/email', {
				method: 'POST',
				body: JSON.stringify({ email, password, name }),
			});
			const data = (await response.json()) as { user: UserInfo; token: string };
			return { user: data.user, session: data.token };
		},

		async deviceRequest() {
			// Names the CLI on the approval page (api-spec §3.1.5).
			const response = await request('/api/device/request', {
				method: 'POST',
				headers: { 'X-Poli-Client': 'cli' },
			});
			return response.json() as Promise<DeviceRequestResult>;
		},

		async devicePoll(deviceCode) {
			const response = await request('/api/device/poll', {
				method: 'POST',
				body: JSON.stringify({ deviceCode }),
			});
			return response.json() as Promise<DevicePollResult>;
		},

		async signOut(session) {
			await request('/api/auth/sign-out', {
				method: 'POST',
				headers: { Authorization: `Bearer ${session}` },
			});
		},

		async getOrganizations(session) {
			const response = await request('/api/organizations', {
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${session}`,
				},
			});
			return response.json() as Promise<
				Array<{ id: string; name: string; slug: string }>
			>;
		},

		async getOrganization(session, orgId) {
			const response = await request(
				`/api/organizations/${idSegment(orgId, 'organization')}`,
				{ headers: { Authorization: `Bearer ${session}` } }
			);
			return response.json() as Promise<OrganizationDetail>;
		},

		async listProjects(session, orgId) {
			const response = await request(
				`/api/organizations/${idSegment(orgId, 'organization')}/projects`,
				{
					headers: {
						'Content-Type': 'application/json',
						Authorization: `Bearer ${session}`,
					},
				}
			);
			return response.json() as Promise<ProjectSummary[]>;
		},

		async listTeams(session, orgId) {
			const response = await request(
				`/api/organizations/${idSegment(orgId, 'organization')}/teams`,
				{ headers: { Authorization: `Bearer ${session}` } }
			);
			return response.json() as Promise<TeamSummary[]>;
		},

		async createProject(session, orgId, payload) {
			const response = await request(
				`/api/organizations/${idSegment(orgId, 'organization')}/projects`,
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						Authorization: `Bearer ${session}`,
					},
					body: JSON.stringify(payload),
				}
			);
			return response.json() as Promise<{ id: string; access?: ProjectAccess }>;
		},

		async getMe(authorization, orgIdHeader) {
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				Authorization: authorization,
			};
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			const response = await request('/v1/me', {
				method: 'GET',
				headers,
			});
			return response.json() as Promise<MeResponse>;
		},

		async getDocument(authorization, orgIdHeader, id) {
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				Authorization: authorization,
			};
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			const response = await request(`/v1/documents/${encodeURIComponent(id)}`, {
				method: 'GET',
				headers,
			});
			return response.json() as Promise<DocumentDescriptor>;
		},

		async deleteDocument(authorization, orgIdHeader, id) {
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				Authorization: authorization,
			};
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			await request(`/v1/documents/${encodeURIComponent(id)}`, {
				method: 'DELETE',
				headers,
			});
		},

		async documentPreview(authorization, orgIdHeader, id) {
			const headers: Record<string, string> = {
				Authorization: authorization,
			};
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			const response = await request(
				`/v1/documents/${encodeURIComponent(id)}/preview`,
				{
					method: 'GET',
					headers,
				}
			);
			return readPreviewHtml(response);
		},

		async documentProof(authorization, orgIdHeader, id) {
			const headers: Record<string, string> = { Authorization: authorization };
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			const response = await request(`/v1/documents/${idSegment(id, 'document')}/proof`, {
				method: 'GET',
				headers,
			});
			return parseDocumentProofResult(await readJson(response, 'the document proof'));
		},

		async verifyIntegrity(authorization, orgIdHeader, sha256) {
			const headers: Record<string, string> = { Authorization: authorization };
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			const response = await request('/v1/integrity/verify', {
				method: 'POST',
				headers,
				body: JSON.stringify({ sha256 }),
			});
			return parseIntegrityMatches(await readJson(response, 'the integrity lookup'));
		},

		async documentThumbnails(authorization, orgIdHeader, id, options) {
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				Authorization: authorization,
			};
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			const thumbnails: Record<string, unknown> = {};
			if (options.shortSide !== undefined) thumbnails.shortSide = options.shortSide;
			if (options.format !== undefined) thumbnails.format = options.format;
			if (options.quality !== undefined) thumbnails.quality = options.quality;
			if (options.pages !== undefined) thumbnails.pages = options.pages;
			const response = await request(
				`/v1/documents/${encodeURIComponent(id)}/thumbnails`,
				{
					method: 'POST',
					headers,
					body: JSON.stringify({ thumbnails }),
				}
			);
			const data = (await response.json()) as { thumbnails: ThumbnailResult[] };
			return data.thumbnails;
		},

		async render(authorization, orgIdHeader, payload) {
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				Authorization: authorization,
			};
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			const response = await request('/v1/render', {
				method: 'POST',
				headers,
				body: JSON.stringify(payload),
			});
			return response.json() as Promise<RenderResult>;
		},

		async renderDraft(authorization, orgIdHeader, payload) {
			const response = await request('/v1/render/draft', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: authorization,
					'X-Poli-Org-Id': orgIdHeader,
				},
				body: JSON.stringify(payload),
			});
			return Buffer.from(await response.arrayBuffer());
		},

		async previewTemplate(authorization, orgIdHeader, payload) {
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				Authorization: authorization,
			};
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			const response = await request('/v1/preview', {
				method: 'POST',
				headers,
				body: JSON.stringify(payload),
			});
			return readPreviewHtml(response);
		},

		async patchFiles(session, orgId, projectId, body) {
			const response = await request(
				`/api/organizations/${idSegment(orgId, 'organization')}/projects/${idSegment(projectId, 'project')}/files`,
				{
					method: 'PATCH',
					headers: {
						'Content-Type': 'application/json',
						Authorization: `Bearer ${session}`,
					},
					body: JSON.stringify(body),
				}
			);
			return parsePatchFilesResult(await response.json());
		},

		async listDraftFiles(session, orgId, projectId) {
			// `include=extra`: the text files too (api-spec §8.9); without it the API leaves them out.
			const response = await request(
				`/api/organizations/${idSegment(orgId, 'organization')}/projects/${idSegment(projectId, 'project')}/files?include=extra`,
				{ headers: { Authorization: `Bearer ${session}` } }
			);
			return parseDraftFiles(await response.json(), origin);
		},

		async prepareDraftUpload(session, orgId, projectId, files) {
			const response = await request(
				`/api/organizations/${idSegment(orgId, 'organization')}/projects/${idSegment(projectId, 'project')}/uploads`,
				{
					method: 'POST',
					headers: { Authorization: `Bearer ${session}` },
					body: JSON.stringify({ target: { kind: 'draft' }, files }),
				}
			);
			return parsePreparedUpload(await response.json(), files, origin);
		},

		async preparePublishUpload(authorization, orgIdHeader, project, environment, files) {
			const response = await request(`/v1/projects/${idSegment(project, 'project')}/uploads`, {
				method: 'POST',
				headers: {
					Authorization: authorization,
					...(orgIdHeader ? { 'X-Poli-Org-Id': orgIdHeader } : {}),
				},
				body: JSON.stringify({ target: { kind: 'publish', environment }, files }),
			});
			return parsePreparedUpload(await response.json(), files, origin);
		},

		async listEnvironments(authorization, orgId) {
			const response = await request(
				`/api/organizations/${idSegment(orgId, 'organization')}/environments`,
				{
					headers: {
						'Content-Type': 'application/json',
						Authorization: authorization,
					},
				}
			);
			return response.json() as Promise<EnvironmentInfo[]>;
		},

		async getProjectEnvironments(session, orgId, projectId) {
			const response = await request(
				`/api/organizations/${idSegment(orgId, 'organization')}/projects/${idSegment(projectId, 'project')}/environments`,
				{
					headers: {
						'Content-Type': 'application/json',
						Authorization: `Bearer ${session}`,
					},
				}
			);
			return response.json() as Promise<ProjectEnvironmentState[]>;
		},

		async removeProjectFromEnvironment(session, orgId, projectId, environment) {
			await request(
				`/api/organizations/${idSegment(orgId, 'organization')}/projects/${idSegment(projectId, 'project')}/environments/${idSegment(environment, 'environment')}`,
				{
					method: 'DELETE',
					headers: {
						'Content-Type': 'application/json',
						Authorization: `Bearer ${session}`,
					},
				}
			);
		},

		async publish(authorization, orgIdHeader, project, body) {
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				Authorization: authorization,
			};
			if (orgIdHeader) {
				headers['X-Poli-Org-Id'] = orgIdHeader;
			}
			const response = await request(
				`/v1/projects/${idSegment(project, 'project')}/publish`,
				{
					method: 'POST',
					headers,
					body: JSON.stringify(body),
				}
			);
			return response.json() as Promise<PublishResult>;
		},
	};
}

/**
 * The session token a request sent, if it sent one: a bearer that is not an
 * API key (`pp_…`), the API's own discriminator (api-spec §3.2).
 */
function sessionSent(headers: RequestInit['headers']): string | undefined {
	const authorization = new Headers(headers).get('Authorization');
	const match = authorization === null ? null : /^Bearer (.+)$/.exec(authorization);
	if (!match || match[1].startsWith('pp_')) return undefined;
	return match[1];
}

/** The answers that mean the session sent has ended (api-spec §3.1.8). */
function endsSession(error: ApiError, path: string): boolean {
	if (error.httpStatus !== 401) return false;
	return (
		error.code === 'SESSION_EXPIRED' ||
		error.code === 'UNAUTHORIZED' ||
		(error.code === 'MISSING_API_KEY' && path.startsWith('/v1/'))
	);
}

/**
 * Deletes the stored token the API just refused, keeping the rest of the
 * credentials file. A store that cannot be changed is left as it is: the
 * error still tells the user to log in again, which replaces the token.
 */
async function forgetEndedSession(origin: string, session: string): Promise<void> {
	try {
		// Loaded here: the credentials module depends on this one.
		const { forgetSession } = await import('./credentials.js');
		await forgetSession(origin, session);
	} catch {
		// See above.
	}
}

async function buildApiError(response: Response): Promise<ApiError> {
	const text = await response.text();
	const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));
	const { code, message: serverText } = parseErrorBody(text, response.status);
	// Command error handlers print the message to stderr as is.
	const message = oneLine(serverText);

	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}

	const typed = code ? TYPED_ERROR_REGISTRY[code] : undefined;
	if (typed) {
		const error = new typed(message, retryAfter, body, response.status);
		error.body = body;
		return error;
	}

	return new ApiError(code ?? 'UNKNOWN', response.status, message, retryAfter, body);
}

function parsePatchFilesResult(raw: unknown): PatchFilesResult {
	const body = raw as { syncedAt?: unknown; files?: unknown } | null;
	if (typeof body !== 'object' || body === null || typeof body.syncedAt !== 'string') {
		throw unexpectedAnswer('the sync result');
	}
	const files = body.files ?? [];
	if (!Array.isArray(files)) throw unexpectedAnswer('the sync result');
	return {
		syncedAt: body.syncedAt,
		files: files.map((item) => {
			const f = item as { path?: unknown; sha256?: unknown } | null;
			if (
				typeof f !== 'object' ||
				f === null ||
				typeof f.path !== 'string' ||
				typeof f.sha256 !== 'string' ||
				!HEX64.test(f.sha256)
			) {
				throw unexpectedAnswer('the sync result');
			}
			return { path: f.path, sha256: f.sha256 };
		}),
	};
}

/** The body of a successful answer as JSON; a body that is not JSON is an unexpected answer. */
async function readJson(response: Response, what: string): Promise<unknown> {
	try {
		return await response.json();
	} catch {
		throw unexpectedAnswer(what);
	}
}

const DOCUMENT_STATES: readonly unknown[] = ['available', 'deleted', 'expired'];
/** Three base64url parts: header, payload, signature. */
const COMPACT_JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);
const isStringOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';

/**
 * The proof is untrusted: the fields the CLI reads are checked, none is quoted
 * in an error. The received object is returned as is, so a field a later API
 * adds is still in `--json`.
 */
function parseDocumentProofResult(raw: unknown): DocumentProofResult {
	const what = 'the document proof';
	if (!isRecord(raw) || typeof raw.jws !== 'string' || !COMPACT_JWS.test(raw.jws)) {
		throw unexpectedAnswer(what);
	}
	const proof = raw.proof;
	if (!isRecord(proof) || !isRecord(proof.document) || !isRecord(proof.hashes)) {
		throw unexpectedAnswer(what);
	}
	const { document, hashes } = proof;
	if (
		typeof proof.iss !== 'string' ||
		typeof proof.iat !== 'number' ||
		typeof proof.type !== 'string' ||
		typeof proof.version !== 'number' ||
		!isStringOrNull(proof.engineVersion) ||
		typeof document.id !== 'string' ||
		typeof document.organizationId !== 'string' ||
		!isStringOrNull(document.projectId) ||
		!isStringOrNull(document.projectSlug) ||
		!isStringOrNull(document.templateSlug) ||
		typeof document.environment !== 'string' ||
		typeof document.createdAt !== 'string' ||
		typeof document.pageCount !== 'number' ||
		typeof document.sizeBytes !== 'number' ||
		typeof document.format !== 'string' ||
		!DOCUMENT_STATES.includes(document.state) ||
		typeof hashes.pdfSha256 !== 'string' ||
		!HEX64.test(hashes.pdfSha256) ||
		!(
			hashes.dataSha256 === null ||
			(typeof hashes.dataSha256 === 'string' && HEX64.test(hashes.dataSha256))
		) ||
		!isStringOrNull(hashes.bundleHash)
	) {
		throw unexpectedAnswer(what);
	}
	return raw as unknown as DocumentProofResult;
}

/** The lookup's answer is untrusted: every match is checked, none is quoted in an error. */
function parseIntegrityMatches(raw: unknown): IntegrityMatch[] {
	const what = 'the integrity lookup';
	if (!isRecord(raw) || !Array.isArray(raw.matches)) throw unexpectedAnswer(what);
	return raw.matches.map((item: unknown) => {
		if (
			!isRecord(item) ||
			typeof item.documentId !== 'string' ||
			!isStringOrNull(item.projectSlug) ||
			!isStringOrNull(item.templateSlug) ||
			typeof item.environment !== 'string' ||
			typeof item.createdAt !== 'string' ||
			!DOCUMENT_STATES.includes(item.state)
		) {
			throw unexpectedAnswer(what);
		}
		return item as unknown as IntegrityMatch;
	});
}

/** The listing is untrusted: every entry is checked, none is quoted in an error. */
function parseDraftFiles(raw: unknown, apiOrigin: string): DraftFile[] {
	const files = (raw as { files?: unknown } | null)?.files;
	if (!Array.isArray(files)) throw unexpectedAnswer('the draft listing');
	const originHost = new URL(apiOrigin).hostname;
	const localApi = originHost === 'localhost' || originHost === '127.0.0.1';
	return files.map((item) => {
		const f = item as Record<string, unknown> | null;
		if (
			typeof f !== 'object' ||
			f === null ||
			typeof f.path !== 'string' ||
			typeof f.size !== 'number' ||
			!Number.isInteger(f.size) ||
			f.size < 0 ||
			f.size > MAX_DRAFT_FILE_BYTES ||
			typeof f.sha256 !== 'string' ||
			!HEX64.test(f.sha256) ||
			typeof f.url !== 'string' ||
			typeof f.expiresAt !== 'string' ||
			!isAllowedDownloadUrl(f.url, localApi)
		) {
			throw unexpectedAnswer('the draft listing');
		}
		return {
			path: f.path,
			size: f.size,
			sha256: f.sha256,
			url: f.url,
			expiresAt: f.expiresAt,
		};
	});
}

/**
 * The prepare's answer is untrusted: every declared file gets one `https`
 * URL (`http` only against a local API) or is reused, nothing else. No
 * value is quoted in an error: a URL is a credential.
 */
function parsePreparedUpload(
	raw: unknown,
	declared: DeclaredFile[],
	apiOrigin: string
): PreparedUpload {
	const answer = raw as { uploadId?: unknown; files?: unknown; reused?: unknown } | null;
	const invalid = () => unexpectedAnswer('the upload prepare');
	if (typeof answer?.uploadId !== 'string' || answer.uploadId === '') throw invalid();
	if (!Array.isArray(answer.files)) throw invalid();
	const reused = answer.reused ?? [];
	if (!Array.isArray(reused) || !reused.every((p) => typeof p === 'string')) throw invalid();
	const originHost = new URL(apiOrigin).hostname;
	const localApi = originHost === 'localhost' || originHost === '127.0.0.1';
	const paths = new Set(declared.map((f) => f.path));
	const answered = new Set<string>();
	const files = answer.files.map((item) => {
		const f = item as Record<string, unknown> | null;
		if (
			typeof f !== 'object' ||
			f === null ||
			typeof f.path !== 'string' ||
			!paths.has(f.path) ||
			answered.has(f.path) ||
			typeof f.url !== 'string' ||
			!isAllowedDownloadUrl(f.url, localApi) ||
			typeof f.headers !== 'object' ||
			f.headers === null ||
			!Object.values(f.headers).every((v) => typeof v === 'string')
		) {
			throw invalid();
		}
		answered.add(f.path);
		return { path: f.path, url: f.url, headers: f.headers as Record<string, string> };
	});
	if ([...paths].some((p) => !answered.has(p) && !reused.includes(p))) throw invalid();
	return { uploadId: answer.uploadId, files, reused: reused as string[] };
}

function isAllowedDownloadUrl(value: string, localApi: boolean): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	return url.protocol === 'https:' || (localApi && url.protocol === 'http:');
}

/**
 * Read the code and a human-readable message from an error response body.
 * Two JSON shapes reach the CLI:
 *
 *  - the API envelope (api-spec §4.1): `{ error: "<CODE>", detail?, issues?, requestId }`.
 *    `detail` is optional: most errors carry only the code.
 *  - Better Auth, for `/api/auth/*` (sign-in, sign-up): `{ code, message }`.
 *
 * Anything else (a non-JSON body, an API Gateway `{ message }`) has no code.
 */
function parseErrorBody(text: string, status: number): { code?: string; message: string } {
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return { message: text.trim() === '' ? `HTTP ${status}` : text };
	}
	if (typeof body !== 'object' || body === null) {
		return { message: text };
	}

	const fields = body as Record<string, unknown>;
	const code =
		typeof fields.error === 'string'
			? fields.error
			: typeof fields.code === 'string'
				? fields.code
				: undefined;
	const reason =
		typeof fields.detail === 'string'
			? fields.detail
			: typeof fields.message === 'string'
				? fields.message
				: undefined;
	const issues = formatIssues(fields.issues);

	if (reason !== undefined) {
		return { code, message: issues ? `${reason}: ${issues}` : reason };
	}
	if (code !== undefined) {
		return { code, message: issues ? `${status} ${code}: ${issues}` : `${status} ${code}` };
	}
	return { message: text };
}

/** `{ name: ['Too short'], slug: ['Required'] }` → `name: Too short; slug: Required`. */
function formatIssues(issues: unknown): string | undefined {
	if (typeof issues !== 'object' || issues === null) return undefined;
	const parts = Object.entries(issues as Record<string, unknown>)
		.filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
		.map(([field, messages]) => `${field}: ${messages.map(String).join(', ')}`);
	return parts.length > 0 ? parts.join('; ') : undefined;
}

function parseRetryAfter(header: string | null): number | undefined {
	if (!header) return undefined;
	const seconds = Number.parseInt(header, 10);
	return Number.isFinite(seconds) ? seconds : undefined;
}

function formatNetworkError(url: string, err: TypeError): string {
	const cause = (err as TypeError & { cause?: unknown }).cause;
	const reason = describeCause(cause);
	return `Cannot reach the API.\n  URL:    ${url}\n  Reason: ${reason}`;
}

function describeCause(cause: unknown): string {
	if (!cause) return 'unknown network failure';
	if (cause instanceof Error) {
		const code = (cause as Error & { code?: string }).code;
		return code ? `${cause.message} (${code})` : cause.message;
	}
	return String(cause);
}
