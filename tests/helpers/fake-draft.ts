import { createHash } from 'node:crypto';
import {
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

function mockOf(path: string): string | null {
	const match = /^templates\/([^/]+)\/([^/]+)\.html$/.exec(path);
	return match && match[1] === match[2] ? `templates/${match[1]}/${match[1]}.json` : null;
}

export interface FakeDraft {
	/** The draft as the server holds it, by path. */
	files: Map<string, Buffer>;
	/** Every `patchFiles` body received, conflicting ones included. */
	bodies: PatchFilesBody[];
	/** `listDraftFiles` and `patchFiles` as the API answers them. */
	api: Pick<ApiClient, 'listDraftFiles' | 'patchFiles'>;
	/** Serves the listing's URLs; stub it as the global `fetch`. */
	fetch: typeof fetch;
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

	const draft: FakeDraft = {
		files,
		bodies,
		legacyAnswers: false,
		api: {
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
				for (const entry of [...body.added, ...body.modified])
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
				const written: Array<{ path: string; sha256: string }> = [];
				for (const entry of [...body.added, ...body.modified]) {
					const bytes = Buffer.from(
						entry.content,
						entry.encoding === 'base64' ? 'base64' : 'utf8'
					);
					files.set(entry.path, bytes);
					written.push({ path: entry.path, sha256: sha(bytes) });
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
		fetch: (async (input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input);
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
	for (const [path, content] of await readAllProjectFiles(dir)) {
		const entry = toProjectFileEntry(path, content);
		draft.files.set(
			path,
			Buffer.from(entry.content, entry.encoding === 'base64' ? 'base64' : 'utf8')
		);
	}
}
