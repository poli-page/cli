import { createHash } from 'node:crypto';
import {
	ApiError,
	DraftConflictError,
	type ApiClient,
	type DraftConflict,
	type DraftFile,
	type PatchFilesBody,
	type PatchFilesResult,
} from '../../src/api-client.js';
import { toProjectFileEntry } from '../../src/project-files.js';
import { readAllProjectFiles } from '../../src/project-sync.js';

function sha(bytes: Buffer): string {
	return createHash('sha256').update(bytes).digest('hex');
}

const URL_PREFIX = 'https://files.example/draft/';
const UPLOAD_PREFIX = 'https://uploads.example/';

function mockOf(path: string): string | null {
	const match = /^templates\/([^/]+)\/([^/]+)\.html$/.exec(path);
	return match && match[1] === match[2] ? `templates/${match[1]}/${match[1]}.json` : null;
}

export interface FakeDraft {
	/** The draft as the server holds it, by path. */
	files: Map<string, Buffer>;
	/** Every `patchFiles` body received, conflicting ones included. */
	bodies: PatchFilesBody[];
	/** `listDraftFiles`, `prepareDraftUpload` and `patchFiles` as the API answers them. */
	api: Pick<ApiClient, 'listDraftFiles' | 'patchFiles' | 'prepareDraftUpload'>;
	/** Serves the listing's URLs and takes the staged `PUT`s; stub it as the global `fetch`. */
	fetch: typeof fetch;
	/** Every staged upload prepared, by id: the declared files and the bytes `PUT` so far. */
	uploads: Map<string, { declared: Map<string, string>; staged: Map<string, Buffer> }>;
	/** Answer a sync with no hashes, as an API from before the bases. */
	legacyAnswers: boolean;
}

/**
 * An in-memory cloud draft: checks the bases of a sync as the API does
 * (all or nothing, `409 DRAFT_CONFLICT`), writes it, and answers with the
 * hashes of the files it wrote.
 */
export function createFakeDraft(initial: Record<string, string | Buffer> = {}): FakeDraft {
	const files = new Map<string, Buffer>();
	for (const [path, content] of Object.entries(initial)) {
		files.set(path, Buffer.isBuffer(content) ? content : Buffer.from(content));
	}
	const bodies: PatchFilesBody[] = [];
	const uploads: FakeDraft['uploads'] = new Map();

	const draft: FakeDraft = {
		files,
		bodies,
		uploads,
		legacyAnswers: false,
		api: {
			async prepareDraftUpload(_session, _orgId, _projectId, declared) {
				const uploadId = `upload-${uploads.size + 1}`;
				uploads.set(uploadId, {
					declared: new Map(declared.map((f) => [f.path, f.sha256])),
					staged: new Map(),
				});
				return {
					uploadId,
					reused: [],
					files: declared.map((f) => ({
						path: f.path,
						url: `${UPLOAD_PREFIX}${uploadId}/${encodeURIComponent(f.path)}`,
						headers: { 'Content-Length': String(f.size) },
					})),
				};
			},
			async listDraftFiles(): Promise<DraftFile[]> {
				return [...files]
					.sort(([a], [b]) => (a < b ? -1 : 1))
					.map(([path, bytes]) => ({
						path,
						size: bytes.length,
						sha256: sha(bytes),
						url: URL_PREFIX + encodeURIComponent(path),
						expiresAt: '2099-01-01T00:00:00.000Z',
					}));
			},
			async patchFiles(_session, _orgId, _projectId, body): Promise<PatchFilesResult> {
				bodies.push(body);
				const conflicts: DraftConflict[] = [];
				const check = (path: string, base: string | null | undefined) => {
					if (base === undefined) return;
					const current = files.get(path);
					const remote = current ? sha(current) : null;
					if (remote !== base) conflicts.push({ path, remoteSha256: remote });
				};
				for (const entry of [...body.added, ...body.modified, ...(body.files ?? [])])
					check(entry.path, entry.baseSha256);
				for (const entry of body.deleted) {
					if (typeof entry !== 'string') check(entry.path, entry.baseSha256);
				}
				if (conflicts.length > 0) {
					throw new DraftConflictError('Draft conflict', undefined, {
						error: 'DRAFT_CONFLICT',
						conflicts,
					});
				}
				const upload = body.uploadId === undefined ? undefined : uploads.get(body.uploadId);
				if (body.uploadId !== undefined && !upload) {
					throw new ApiError('UPLOAD_NOT_FOUND', 404, 'Upload not found');
				}
				for (const f of body.files ?? []) {
					const bytes = upload!.staged.get(f.path);
					if (
						upload!.declared.get(f.path) !== f.sha256 ||
						!bytes ||
						sha(bytes) !== f.sha256
					) {
						throw new ApiError('UPLOAD_FILE_MISSING', 409, `Not uploaded: ${f.path}`);
					}
				}
				if (body.uploadId !== undefined) uploads.delete(body.uploadId);
				const written: Array<{ path: string; sha256: string }> = [];
				for (const entry of [...body.added, ...body.modified]) {
					const bytes = Buffer.from(
						entry.content,
						entry.encoding === 'base64' ? 'base64' : 'utf8'
					);
					files.set(entry.path, bytes);
					written.push({ path: entry.path, sha256: sha(bytes) });
				}
				for (const f of body.files ?? []) {
					files.set(f.path, upload!.staged.get(f.path)!);
					written.push({ path: f.path, sha256: f.sha256 });
				}
				for (const entry of body.deleted) {
					const path = typeof entry === 'string' ? entry : entry.path;
					files.delete(path);
					// As the API: deleting a template deletes its mock, checked
					// only when the body names the mock with its own base.
					const mock = mockOf(path);
					if (mock) files.delete(mock);
				}
				const syncedAt = '2026-12-03T10:00:00.000Z';
				// The client reads an answer without `files` as an empty list.
				return { syncedAt, files: draft.legacyAnswers ? [] : written };
			},
		},
		fetch: (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (init?.method === 'PUT' && url.startsWith(UPLOAD_PREFIX)) {
				const [uploadId, path] = url.slice(UPLOAD_PREFIX.length).split('/');
				const upload = uploads.get(uploadId!);
				if (!upload) return new Response('expired', { status: 403 });
				upload.staged.set(decodeURIComponent(path!), Buffer.from(init.body as Buffer));
				return new Response(null, { status: 200 });
			}
			const bytes = files.get(decodeURIComponent(url.slice(URL_PREFIX.length)));
			if (!url.startsWith(URL_PREFIX) || !bytes)
				return new Response('missing', { status: 404 });
			return new Response(bytes, { status: 200 });
		}) as typeof fetch,
	};
	return draft;
}

/**
 * `overrides` backed by `draft`: `listDraftFiles` lists the draft, and an
 * overriding `patchFiles` answers first (it may throw), then the draft
 * applies the body and answers its hashes with the override's `syncedAt`.
 */
export function withFakeDraft(draft: FakeDraft, overrides: Partial<ApiClient>): Partial<ApiClient> {
	const patch = overrides.patchFiles;
	return {
		...overrides,
		listDraftFiles: overrides.listDraftFiles ?? draft.api.listDraftFiles,
		patchFiles: async (session, orgId, projectId, body) => {
			if (!patch) return draft.api.patchFiles(session, orgId, projectId, body);
			const answer = await patch(session, orgId, projectId, body);
			const applied = await draft.api.patchFiles(session, orgId, projectId, body);
			return { ...applied, syncedAt: answer.syncedAt };
		},
	};
}

/** Puts the folder's project files in the draft, as a sync would have left them. */
export async function mirrorFolder(draft: FakeDraft, dir: string): Promise<void> {
	for (const [path, content] of (await readAllProjectFiles(dir)).contents) {
		const entry = toProjectFileEntry(path, content);
		draft.files.set(
			path,
			Buffer.from(entry.content, entry.encoding === 'base64' ? 'base64' : 'utf8')
		);
	}
}
