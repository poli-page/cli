import { Command } from 'commander';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ServerResponse } from 'node:http';
import {
	ApiError,
	NetworkError,
	ProjectNotFoundError,
	ProjectRoleRequiredError,
	type ApiClient,
} from '../api-client.js';
import { resolveCloudContext } from '../cloud-context.js';
import { confirmLinkPrompt, type LinkTarget } from '../cloud-link.js';
import { createFileWatcher, type FileWatcher, type FileWatcherOptions } from '../file-watcher.js';
import {
	createProjectSyncer,
	isNotHere,
	listProjectFiles,
	SyncConflictError,
	UnresolvedConflictsError,
	type ProjectSyncOutcome,
} from '../project-sync.js';
import { UnsyncedReferenceError } from '../unsynced-references.js';
import { resolveConflicts, type Conflict } from '../draft-files.js';
import {
	findTemplate,
	loadProject,
	loadTemplate,
	unwrapMockJson,
	type TemplateEntry,
} from '../project-loader.js';
import type { PoliPageManifest } from '../manifest.js';
import { isLocaleTag } from '../manifest.schema.js';
import { errorToExitCode, ExitCode, UsageError } from '../exit-codes.js';
import { oneLine } from '../output.js';
import {
	startDevServer,
	securityHeaders,
	DEFAULT_DEV_PORT,
	type DevServer,
	type DevServerRequest,
} from '../dev-server.js';
import {
	DEV_PAGE_HTML,
	DEV_PAGE_SECURITY_HEADERS,
	DEV_PLACEHOLDER_HTML,
	DEV_PLACEHOLDER_SECURITY_HEADERS,
} from '../dev-page.js';

const DEFAULT_DEBOUNCE_MS = 300;

/** The locale a draft renders in when nothing names one, as the API does. */
const DEFAULT_RENDER_LOCALE = 'en-US';

export type DevEventType =
	| 'ready'
	| 'syncing'
	| 'synced'
	| 'rendering'
	| 'rendered'
	| 'error'
	/** Conflicts skipped for this session: those files are not synced. */
	| 'paused'
	| 'stopped';

export interface DevEvent {
	type: DevEventType;
	message?: string;
	template?: string;
	/** `paused`: the skipped paths, sorted. */
	paths?: string[];
}

/** The answer to one draft conflict: keep the local file, take the cloud's, or leave it for later. */
export type ConflictChoice = 'mine' | 'theirs' | 'skip';

export type DevStatus = 'idle' | 'syncing' | 'rendering';

export interface DevError {
	/** Which step produced it — the overlay titles itself from this. */
	stage: 'sync' | 'render' | 'project';
	message: string;
	file?: string;
	line?: number;
	column?: number;
}

/** The snapshot handed to the browser on `/state` and over SSE. */
export interface DevState {
	templates: string[];
	activeTemplate: string | null;
	pinned: boolean;
	status: DevStatus;
	/** Bumped on every successful render — the browser's reload trigger. */
	renderVersion: number;
	error: DevError | null;
	lastRenderedAt: string | null;
	/** Conflicts skipped for this session, sorted: these files are not synced. */
	paused: string[];
}

export interface DevOptions {
	/**
	 * `false` (`--no-preview`): no server, no browser, no render; the same
	 * start-up, sync loop and conflict handling. Defaults to true.
	 */
	preview?: boolean;
	cwd?: string;
	homeDir?: string;
	apiClient?: ApiClient;
	port?: number;
	maxPortAttempts?: number;
	/** Open the browser on start. Defaults to true. */
	open?: boolean;
	/** `-d, --data <path>` — overrides every template's mock, like `poli render -d`. */
	data?: string;
	signal?: AbortSignal;
	watcherFactory?: (options: FileWatcherOptions) => FileWatcher;
	debounceMs?: number;
	onEvent?: (event: DevEvent) => void;
	/** Injectable for tests — defaults to the `open` package. */
	openFn?: (url: string) => Promise<unknown>;
	/** Asks before the first sync of an unconfirmed folder; absent, such a folder is refused. */
	confirmLink?: (target: LinkTarget) => Promise<boolean>;
	/**
	 * Asks about one draft conflict. Absent (nobody can answer: no terminal),
	 * a conflict stops the session with exit 7 and the `poli sync` commands.
	 */
	resolveConflict?: (
		conflict: Conflict,
		context: { signal: AbortSignal }
	) => Promise<ConflictChoice>;
}

export interface DevSession {
	/** `null` without the preview. */
	readonly url: string | null;
	readonly port: number | null;
	getState(): DevState;
	/** Resolves once the in-flight sync/render work has settled. */
	close(): Promise<void>;
	/**
	 * Settles once the session has stopped: resolves after `close()`,
	 * rejects with the error that stopped it (an unresolved conflict, or
	 * access to the project lost).
	 */
	readonly done: Promise<void>;
}

/**
 * The `select` prompt `poli dev` asks a conflict with, in a terminal. The
 * session's signal cancels it (`AbortPromptError`); Ctrl-C rejects it with
 * `ExitPromptError`, as the prompt holds stdin in raw mode. A file this
 * folder does not have is asked with "Skip for now" as the default: keeping
 * "mine" deletes it from the draft.
 */
export async function conflictPrompt(
	conflict: Conflict,
	context: { signal: AbortSignal }
): Promise<ConflictChoice> {
	const { select } = await import('@inquirer/prompts');
	const path = oneLine(conflict.path);
	if (isNotHere(conflict)) {
		return select<ConflictChoice>(
			{
				message: `${path} is in the cloud draft but not in this folder (deleted here, or never synced).`,
				choices: [
					{ name: 'Keep mine (delete it from the draft)', value: 'mine' },
					{ name: "Take the cloud's", value: 'theirs' },
					{ name: 'Skip for now', value: 'skip' },
				],
				default: 'skip',
			},
			{ signal: context.signal }
		);
	}
	return select<ConflictChoice>(
		{
			message:
				conflict.remoteSha256 === null
					? `${path} was deleted in the cloud draft and changed here.`
					: conflict.reconciled
						? `${path} differs from the cloud draft.`
						: `${path} changed both here and in the cloud draft.`,
			choices: [
				{ name: 'Keep mine', value: 'mine' },
				{ name: "Take the cloud's", value: 'theirs' },
				{ name: 'Skip for now', value: 'skip' },
			],
		},
		{ signal: context.signal }
	);
}

/**
 * The project is gone or no longer this user's to edit (its access changed):
 * every later sync would fail the same way, so the session stops with the
 * error's message and exit code instead of retrying on every save.
 */
function isAccessLost(err: unknown): boolean {
	return err instanceof ProjectNotFoundError || err instanceof ProjectRoleRequiredError;
}

/** Ctrl-C at a prompt, or the prompt cancelled by the session: stop, as Ctrl-C does. */
class StopRequested extends Error {}

function isPromptCancel(err: unknown): boolean {
	const name = err instanceof Error ? err.name : undefined;
	return name === 'ExitPromptError' || name === 'AbortPromptError';
}

/**
 * A `templates/<name>/…` path belongs to `<name>`. Anything else — a
 * shared partial, `tailwind.css`, an asset, the manifest — belongs to no
 * single template, so it cannot move the follow target.
 */
export function attributeChangedTemplate(
	changedPath: string,
	templateNames: readonly string[]
): string | null {
	const segments = changedPath.split('/');
	if (segments.length < 3) return null;
	if (segments[0] !== 'templates') return null;
	const name = segments[1];
	return templateNames.includes(name) ? name : null;
}

/**
 * Decide which template the view should follow after a sync.
 *
 * "Most recently changed" is resolved per *template-owned* file: only
 * paths under `templates/<name>/` name a template. A batch that touches
 * several of them picks the one whose file has the newest mtime (ties
 * broken alphabetically, so the answer is deterministic).
 *
 * Editing a shared partial, `tailwind.css`, an asset, or the manifest
 * changes many templates at once and therefore names none: the function
 * returns `null`, meaning "keep whatever is on screen and re-render it".
 * That is the honest reading — a shared edit has no single owner, and
 * yanking the user to an arbitrary template would be worse than staying.
 */
export async function pickFollowTarget(
	cwd: string,
	changedPaths: readonly string[],
	templateNames: readonly string[]
): Promise<string | null> {
	const newest = new Map<string, number>();

	for (const changedPath of changedPaths) {
		const template = attributeChangedTemplate(changedPath, templateNames);
		if (!template) continue;
		let mtime = 0;
		try {
			mtime = (await stat(join(cwd, changedPath))).mtimeMs;
		} catch {
			// Deleted between the sync and this stat — it still counts as a
			// change, just without a usable timestamp.
			mtime = 0;
		}
		const current = newest.get(template);
		if (current === undefined || mtime > current) {
			newest.set(template, mtime);
		}
	}

	if (newest.size === 0) return null;

	return [...newest.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

const POSITION_PATTERNS: RegExp[] = [
	// `templates/invoice/invoice.html:42:7`
	/([\w./\\-]+\.(?:html|css|json)):(\d+)(?::(\d+))?/i,
	// `… in invoice.html at line 42, column 7`
	/(?:in|at)\s+([\w./\\-]+\.(?:html|css|json))\D+line\s+(\d+)(?:\D+column\s+(\d+))?/i,
];

/**
 * Pull a `file:line[:column]` out of an engine error message when the
 * engine bothered to include one. The message is always shown verbatim —
 * this only enriches the overlay header, never replaces the text.
 */
export function extractErrorPosition(message: string): {
	file?: string;
	line?: number;
	column?: number;
} {
	for (const pattern of POSITION_PATTERNS) {
		const match = pattern.exec(message);
		if (!match) continue;
		const line = Number.parseInt(match[2], 10);
		const column = match[3] ? Number.parseInt(match[3], 10) : undefined;
		return {
			file: match[1],
			...(Number.isFinite(line) ? { line } : {}),
			...(column !== undefined && Number.isFinite(column) ? { column } : {}),
		};
	}
	return {};
}

function toDevError(stage: DevError['stage'], err: unknown): DevError {
	const message = err instanceof Error ? err.message : String(err);
	return { stage, message, ...extractErrorPosition(message) };
}

interface DraftPdf {
	template: string;
	buffer: Buffer;
}

/**
 * Start the `poli dev` loop and its local server.
 *
 * Deliberately does **not** require a TTY: `poli dev` is a server meant
 * to be composed into a user's own dev script (`concurrently`, `npm-run-all`,
 * a Procfile), all of which pipe child stdout.
 */
export async function startDevSession(
	templateName: string | undefined,
	options: DevOptions = {}
): Promise<DevSession> {
	const cwd = options.cwd ?? process.cwd();
	const preview = options.preview !== false;
	const emit = (event: DevEvent) => options.onEvent?.(event);

	const initial = await loadProject(cwd);
	let manifest: PoliPageManifest = initial.manifest;
	let templates = templateNamesOf(manifest);

	// A legacy link (no `projectSlug`) is refused like `poli render` does,
	// and before the link prompt, so the user never confirms a folder that
	// cannot render.
	if (!manifest.cloud?.projectSlug) {
		throw new Error("This folder isn't linked to a cloud project. Run `poli link` first.");
	}

	// An over-limit file set fails before the first request, not after the server starts.
	await listProjectFiles(cwd);

	// Resolves the session token, the org and the confirmed link — throws
	// the familiar "not logged in" errors before anything is served, so a
	// misconfigured project fails fast instead of booting a server that can
	// never work.
	const { client, ctx } = await resolveCloudContext({
		cwd,
		apiClient: options.apiClient,
		homeDir: options.homeDir,
		confirmLink: options.confirmLink,
	});

	if (templateName !== undefined) {
		// Fail fast on an unknown name given on the command line — same
		// message (and exit code) as `poli render`.
		findTemplate(manifest, templateName);
	}

	// The draft renders through the signed-in session only: an API key
	// gets `403 DRAFT_REQUIRES_SESSION`, so `POLI_PAGE_API_KEY` plays no part.
	const draftAuthorization = `Bearer ${ctx.session}`;

	const state: DevState = {
		templates,
		// The positional argument only chooses the *initial* view. It does
		// not pin — the documented default stays "follow the most recently
		// changed template" until the user clicks Pin.
		activeTemplate: templateName ?? templates[0] ?? null,
		pinned: false,
		status: 'idle',
		renderVersion: 0,
		error: null,
		lastRenderedAt: null,
		paused: [],
	};

	if (preview && templates.length === 0) {
		state.error = {
			stage: 'project',
			message: `No templates declared in poli-page.json. Add one with \`poli new <name>\`.`,
		};
	}

	let lastGoodPdf: DraftPdf | null = null;
	let renderSeq = 0;
	let server: DevServer | null = null;
	let stopped = false;
	// The last sync failure, until a sync succeeds: a render of the (stale)
	// draft must not hide that the local files were not uploaded.
	let syncError: DevError | null = null;
	/** Set the moment `close()` is called — the session is shutting down. */
	let closing: Promise<void> | null = null;
	/**
	 * The watcher batch currently being processed. `close()` awaits it so
	 * "resolves once the in-flight sync/render work has settled" is true
	 * even for a batch that was already past the `stopped` check.
	 */
	let inflightBatch: Promise<void> = Promise.resolve();
	/** Conflicts answered "Skip for now": not asked again while they stay open. */
	const skipped = new Set<string>();
	/** What stopped the session on its own (a conflict nobody can answer). */
	let stopError: unknown = null;
	/** A prompt was cancelled at start-up: the session closes before it returns. */
	let stopRequested = false;
	/** Cancels a pending conflict prompt on abort or `close()`. */
	const prompts = new AbortController();
	options.signal?.addEventListener('abort', () => prompts.abort(), { once: true });
	if (options.signal?.aborted) prompts.abort();
	let settleDone!: (err: unknown) => void;
	const done = new Promise<void>((resolveDone, rejectDone) => {
		settleDone = (err) => (err ? rejectDone(err) : resolveDone());
	});
	// Settled even when nobody waits on it (a caller that only uses `close()`).
	done.catch(() => {});

	function broadcast(): void {
		// During shutdown the SSE responses are being ended — a batch
		// still settling must not write into them.
		if (closing) return;
		server?.broadcast('state', state);
	}

	function setStatus(next: DevStatus): void {
		state.status = next;
		broadcast();
	}

	const syncer = createProjectSyncer({
		cwd,
		client,
		ctx,
		signal: options.signal,
		homeDir: options.homeDir,
	});

	/**
	 * Skipped paths stay skipped only while they are still in conflict: one
	 * settled meanwhile (`poli sync` in another terminal) is asked again if
	 * it ever conflicts again.
	 */
	function refreshPaused(): void {
		const pausedNow = new Set(syncer.paused());
		for (const path of skipped) if (!pausedNow.has(path)) skipped.delete(path);
		state.paused = [...skipped].sort();
	}

	/**
	 * One sync, and the conflicts it reports: each one not skipped yet is
	 * asked (`resolveConflict`), the answers applied (`resolveConflicts`),
	 * and the sync runs again, until only skipped conflicts are left. An
	 * answer that could not be applied (the file moved again) comes back as
	 * a conflict and is asked again. Nobody to ask: `UnresolvedConflictsError`.
	 */
	async function syncResolving(
		first: () => Promise<ProjectSyncOutcome>
	): Promise<ProjectSyncOutcome> {
		const changedPaths = new Set<string>();
		let syncedAt: string | undefined;
		const merge = (outcome: ProjectSyncOutcome) => {
			for (const path of outcome.changedPaths) changedPaths.add(path);
			if (outcome.syncedAt) syncedAt = outcome.syncedAt;
		};
		const merged = (): ProjectSyncOutcome => ({
			changed: changedPaths.size > 0,
			...(syncedAt ? { syncedAt } : {}),
			changedPaths: [...changedPaths],
		});

		for (let attempt = first; ; attempt = () => syncer.sync()) {
			let open: Conflict[];
			try {
				merge(await attempt());
				return merged();
			} catch (err) {
				if (!(err instanceof SyncConflictError)) throw err;
				merge(err.outcome);
				open = err.conflicts.filter((c) => !skipped.has(c.path));
			} finally {
				refreshPaused();
			}
			if (open.length === 0) return merged();
			if (!options.resolveConflict) throw new UnresolvedConflictsError(open);

			const resolutions: Parameters<typeof resolveConflicts>[3] = [];
			const stopping = () => stopped || prompts.signal.aborted;
			for (const conflict of open) {
				if (stopping()) throw new StopRequested();
				let choice: ConflictChoice;
				try {
					choice = await options.resolveConflict(conflict, { signal: prompts.signal });
				} catch (err) {
					if (isPromptCancel(err)) throw new StopRequested();
					throw err;
				}
				if (choice === 'skip') skipped.add(conflict.path);
				else resolutions.push({ ...conflict, choice });
			}
			// An answer given after the session began to stop is not applied.
			if (stopping()) throw new StopRequested();
			refreshPaused();
			if (resolutions.length > 0) {
				const left = new Set(
					(
						await resolveConflicts(ctx, cwd, client, resolutions, options.homeDir)
					).map((c) => c.path)
				);
				syncer.resume(resolutions.map((r) => r.path).filter((path) => !left.has(path)));
			}
		}
	}

	/** The status line names the skipped files after every sync that leaves some. */
	function reportPaused(): void {
		if (state.paused.length > 0) emit({ type: 'paused', paths: [...state.paused] });
	}

	/**
	 * Re-read the manifest so templates added, renamed or removed during
	 * the session show up in the switcher. A broken manifest surfaces in
	 * the overlay and leaves the previous list in place.
	 */
	async function refreshManifest(): Promise<boolean> {
		try {
			const loaded = await loadProject(cwd);
			manifest = loaded.manifest;
			templates = templateNamesOf(manifest);
			state.templates = templates;
			if (state.activeTemplate && !templates.includes(state.activeTemplate)) {
				const gone = state.activeTemplate;
				state.activeTemplate = templates[0] ?? null;
				const message = state.activeTemplate
					? `Template "${gone}" is gone from poli-page.json — switched to "${state.activeTemplate}".`
					: `Template "${gone}" is gone from poli-page.json and none is left.`;
				state.error = { stage: 'project', message };
				emit({ type: 'error', message });
			}
			return true;
		} catch (err) {
			state.error = toDevError('project', err);
			return false;
		}
	}

	async function resolveRenderInput(
		template: string
	): Promise<{ entry: TemplateEntry; data: Record<string, unknown>; locale?: string }> {
		const entry = findTemplate(manifest, template);
		const loaded = await loadTemplate(cwd, entry);
		if (!options.data) {
			return { entry, data: loaded.data, locale: loaded.locale };
		}
		// Re-read on every render so edits to the override file are picked
		// up without restarting the server.
		const dataPath = resolve(cwd, options.data);
		const raw = JSON.parse(await readFile(dataPath, 'utf-8')) as Record<string, unknown>;
		const unwrapped = unwrapMockJson(raw);
		return { entry, data: unwrapped.data, locale: unwrapped.locale };
	}

	/**
	 * The organization's `defaultLocale`, asked once per session and only
	 * when a render needs it. A transient failure (offline, a 5xx, a 429)
	 * is asked again on the next render; any other failure, or a value that
	 * is not a locale tag, is none: the render falls back to
	 * `DEFAULT_RENDER_LOCALE`, without a word.
	 */
	let orgLocale: Promise<string | undefined> | null = null;
	function orgDefaultLocale(): Promise<string | undefined> {
		orgLocale ??= client.getOrganization(ctx.session, ctx.orgId).then(
			(org) => (isLocaleTag(org?.defaultLocale) ? org.defaultLocale : undefined),
			(err: unknown) => {
				const transient =
					err instanceof NetworkError ||
					(err instanceof ApiError && (err.httpStatus >= 500 || err.httpStatus === 429));
				if (transient) orgLocale = null;
				return undefined;
			}
		);
		return orgLocale;
	}

	/**
	 * The locale the draft renders in: the first one set of the data file's
	 * (the render call's in production), the template entry's, the
	 * manifest's, the organization's default, then `en-US`. The API and the
	 * desktop editor resolve it in the same order.
	 */
	async function renderLocale(
		entry: TemplateEntry,
		dataLocale: string | undefined
	): Promise<string> {
		// An empty data-file locale names none, as before.
		const set = dataLocale || entry.locale || manifest.locale;
		if (set !== undefined) return set;
		return (await orgDefaultLocale()) ?? DEFAULT_RENDER_LOCALE;
	}

	function draftPayload(
		entry: TemplateEntry,
		data: Record<string, unknown>,
		locale: string
	): Record<string, unknown> {
		return {
			// The verified project sync writes to, not the manifest re-read on each batch.
			project: ctx.projectSlug,
			template: entry.name,
			data,
			format: entry.format,
			orientation: entry.orientation,
			locale,
		};
	}

	async function render(): Promise<void> {
		const template = state.activeTemplate;
		if (!template) {
			setStatus('idle');
			return;
		}

		const seq = ++renderSeq;
		setStatus('rendering');
		emit({ type: 'rendering', template });

		try {
			// The cloud would render this template without a file it names: say so instead.
			const references = syncer
				.notSynchronised()
				.references.filter(
					(r) => !r.from.startsWith('templates/') || r.from.startsWith(`templates/${template}/`)
				);
			if (references.length > 0) throw new UnsyncedReferenceError(references);
			const { entry, data, locale } = await resolveRenderInput(template);
			const buffer = await client.renderDraft(
				draftAuthorization,
				ctx.orgId,
				draftPayload(entry, data, await renderLocale(entry, locale))
			);
			// A newer render was requested while this one was in flight —
			// drop the stale result rather than flashing it on screen.
			if (seq !== renderSeq) return;
			lastGoodPdf = { template, buffer };
			state.renderVersion += 1;
			state.lastRenderedAt = new Date().toISOString();
			state.error = syncError;
			emit({ type: 'rendered', template });
		} catch (err) {
			if (seq !== renderSeq) return;
			// The last good render stays on screen behind the overlay.
			state.error = toDevError('render', err);
			emit({ type: 'error', template, message: state.error.message });
		} finally {
			if (seq === renderSeq) setStatus('idle');
		}
	}

	async function onBatch(): Promise<void> {
		if (stopped || options.signal?.aborted) return;
		try {
			setStatus('syncing');
			emit({ type: 'syncing' });
			const outcome = await syncResolving(() => syncer.sync());
			syncError = null;
			reportPaused();

			if (!preview) {
				if (outcome.changed) {
					emit({ type: 'synced', message: `${outcome.changedPaths.length} file(s)` });
				}
				state.error = null;
				setStatus('idle');
				return;
			}

			if (!(await refreshManifest())) {
				setStatus('idle');
				return;
			}

			if (outcome.changed) {
				emit({ type: 'synced', message: `${outcome.changedPaths.length} file(s)` });
				if (!state.pinned) {
					const target = await pickFollowTarget(cwd, outcome.changedPaths, templates);
					if (target) state.activeTemplate = target;
				}
			}

			// Render on the sync-completed event — never on a timer. Even a
			// "no changes" batch re-renders: the draft is known good and the
			// user asked for feedback.
			await render();
		} catch (err) {
			if (err instanceof StopRequested) {
				// Ctrl-C at the prompt never reaches the SIGINT handler: stop here.
				void close();
				return;
			}
			if (options.signal?.aborted) return;
			if (err instanceof UnresolvedConflictsError || isAccessLost(err)) {
				// Nobody can answer, or no sync can succeed: stop, and let the
				// caller print the commands or the message.
				stopError = err;
				void close();
				return;
			}
			syncError = state.error = toDevError('sync', err);
			emit({ type: 'error', message: state.error.message });
			setStatus('idle');
		}
	}

	async function handleRequest(request: DevServerRequest): Promise<void> {
		const { method, pathname, query, res } = request;

		if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
			sendHtml(res, DEV_PAGE_HTML, DEV_PAGE_SECURITY_HEADERS);
			return;
		}

		if (method === 'GET' && pathname === '/pdf') {
			if (!lastGoodPdf) {
				sendHtml(res, DEV_PLACEHOLDER_HTML, DEV_PLACEHOLDER_SECURITY_HEADERS);
				return;
			}
			res.writeHead(200, {
				'Content-Type': 'application/pdf',
				'Content-Length': String(lastGoodPdf.buffer.byteLength),
				'Content-Disposition': `inline; filename="${encodeURIComponent(lastGoodPdf.template)}.pdf"`,
				'Cache-Control': 'no-store',
				...securityHeaders({ frameable: true }),
			});
			res.end(lastGoodPdf.buffer);
			return;
		}

		if (method === 'GET' && pathname === '/state') {
			sendJson(res, 200, state);
			return;
		}

		if (method === 'POST' && pathname === '/api/select') {
			const requested = query.get('template');
			if (!requested || !templates.includes(requested)) {
				// The name comes from the request, which may not be the dev
				// page's own: never echo it into the overlay.
				state.error = {
					stage: 'project',
					message: 'Unknown template: pick one listed in poli-page.json.',
				};
				sendJson(res, 404, state);
				broadcast();
				return;
			}
			if (requested !== state.activeTemplate) {
				state.activeTemplate = requested;
				state.error = syncError;
				sendJson(res, 200, state);
				broadcast();
				await render();
				return;
			}
			sendJson(res, 200, state);
			return;
		}

		if (method === 'POST' && pathname === '/api/pin') {
			state.pinned = query.get('value') !== 'false';
			sendJson(res, 200, state);
			broadcast();
			return;
		}

		sendJson(res, 404, { error: `No route for ${method} ${pathname}` });
	}

	// The server comes up before the first render so the URL is printable
	// (and the browser openable) immediately: the page shows its
	// placeholder and follows the first sync/render live over SSE.
	if (preview) {
		server = await startDevServer({
			port: options.port ?? DEFAULT_DEV_PORT,
			maxPortAttempts: options.maxPortAttempts,
			handleRequest,
		});
	}

	emit({
		type: 'ready',
		...(server ? { message: server.url } : {}),
		...(preview && state.activeTemplate ? { template: state.activeTemplate } : {}),
	});

	if (server && options.open !== false) {
		const opener = options.openFn ?? defaultOpen;
		try {
			await opener(server.url);
		} catch {
			// No browser available (headless box, container, CI) — the URL
			// is already printed, so this is not worth failing over.
		}
	}

	// Reconcile a folder with no bases, then send the files changed since
	// the last sync (while `poli dev` was stopped too), so the first render
	// reflects the local files without overwriting anyone's change.
	try {
		setStatus('syncing');
		emit({ type: 'syncing' });
		const outcome = await syncResolving(() => syncer.start());
		reportPaused();
		if (!preview && outcome.changed) {
			emit({ type: 'synced', message: `${outcome.changedPaths.length} file(s)` });
		}
	} catch (err) {
		if (err instanceof StopRequested) {
			stopRequested = true;
		} else if (err instanceof UnresolvedConflictsError || isAccessLost(err)) {
			// Nobody can answer, or no sync can succeed: nothing was rendered,
			// nothing is watched yet.
			stopped = true;
			await server?.close();
			emit({ type: 'stopped' });
			throw err;
		} else {
			syncError = state.error = toDevError('sync', err);
			emit({ type: 'error', message: state.error.message });
		}
	}
	state.status = 'idle';

	if (preview && !stopped && !stopRequested) {
		await render();
	}

	// Only now start watching: a batch arriving mid-bootstrap would race
	// the start-up sync.
	const watcher = stopRequested
		? null
		: (options.watcherFactory ?? createFileWatcher)({
				cwd,
				debounceMs: options.debounceMs ?? DEFAULT_DEBOUNCE_MS,
				// The override is outside the file set, yet a save must re-render.
				extraPaths: preview && options.data ? [resolve(cwd, options.data)] : [],
				onBatch: () => {
					// Chained rather than fire-and-forget so `close()` can await
					// the batch already in flight. `onBatch` handles its own
					// failures; the catch only keeps a surprise rejection from
					// wedging the chain (and with it, `close()`).
					inflightBatch = inflightBatch.then(onBatch).catch(() => {});
				},
			});

	const close = async (): Promise<void> => {
		if (closing) return closing;
		stopped = true;
		// A pending conflict prompt would hold the batch, and with it the close.
		prompts.abort();
		closing = (async () => {
			// No new batches once the watcher is down…
			await watcher?.close();
			// …and the one already past the `stopped` check finishes
			// before the SSE responses and the port go away.
			await inflightBatch;
			await server?.close();
			emit({ type: 'stopped' });
			settleDone(stopError);
		})();
		return closing;
	};

	if (stopRequested) {
		await close();
	} else if (options.signal) {
		if (options.signal.aborted) {
			await close();
		} else {
			options.signal.addEventListener('abort', () => void close(), { once: true });
		}
	}

	return {
		url: server?.url ?? null,
		port: server?.port ?? null,
		getState: () => ({ ...state, templates: [...state.templates], paused: [...state.paused] }),
		close,
		done,
	};
}

/** Start the session and stay up until the abort signal fires. */
export async function executeDev(
	templateName: string | undefined,
	options: DevOptions = {}
): Promise<void> {
	const session = await startDevSession(templateName, options);

	await new Promise<void>((done) => {
		// The session stopped on its own (an unresolved conflict).
		session.done.then(done, done);
		// No signal → the server runs until the process itself is killed.
		// The CLI action always supplies one (SIGINT / SIGTERM).
		if (!options.signal) return;
		if (options.signal.aborted) {
			done();
			return;
		}
		options.signal.addEventListener('abort', () => done(), { once: true });
	});

	await session.close();
	// Rejects with what stopped the session, if anything did.
	await session.done;
}

function templateNamesOf(manifest: PoliPageManifest): string[] {
	return (manifest.templates ?? []).map((entry) => entry.name);
}

function sendHtml(res: ServerResponse, html: string, headers: Record<string, string>): void {
	res.writeHead(200, {
		'Content-Type': 'text/html; charset=utf-8',
		'Cache-Control': 'no-store',
		...headers,
	});
	res.end(html);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store',
	});
	res.end(JSON.stringify(payload));
}

async function defaultOpen(url: string): Promise<unknown> {
	const open = await import('open');
	return open.default(url);
}

export function parsePort(raw: string): number {
	const port = Number.parseInt(raw, 10);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		const error = new Error(
			`Invalid --port "${raw}": expected an integer between 1 and 65535.`
		);
		Object.assign(error, { exitCode: 2 });
		throw error;
	}
	return port;
}

/**
 * `--no-preview` starts no preview, so the flags that configure one are
 * mistakes: refused (exit 2) rather than silently ignored.
 */
export function checkNoPreviewFlags(
	template: string | undefined,
	opts: { port?: string; data?: string; open?: boolean }
): void {
	const named: string[] = [];
	if (template !== undefined) named.push('a template');
	if (opts.port !== undefined) named.push('--port');
	if (opts.data !== undefined) named.push('--data');
	if (opts.open === false) named.push('--no-open');
	if (named.length === 0) return;
	throw new UsageError(
		`--no-preview starts no preview: ${named.join(', ')} only configure${named.length === 1 ? 's' : ''} one. Drop ${named.length === 1 ? 'it' : 'them'}, or drop --no-preview.`
	);
}

/**
 * `poli watch` was removed, not aliased: `poli dev --no-preview` is its
 * loop. Hidden from the help, it only says so and exits 2, whatever it is
 * given, so a script written for 0.11 fails with the replacement named.
 */
export function registerRemovedWatchCommand(program: Command): void {
	program
		.command('watch', { hidden: true })
		.allowUnknownOption()
		.allowExcessArguments()
		.action(() => {
			console.error('poli watch was removed: use poli dev --no-preview');
			process.exitCode = ExitCode.INVALID_USAGE;
		});
}

export function registerDevCommand(program: Command): void {
	program
		.command('dev')
		.description(
			'Live PDF preview of the cloud draft: sync each save, render the draft through your session, reload the browser'
		)
		.argument('[template]', 'Template to show first (defaults to the first in the manifest)')
		.option('-p, --port <n>', `Port to listen on (default: ${DEFAULT_DEV_PORT})`)
		.option('-d, --data <path>', 'JSON data file (overrides the template mock)')
		.option('--no-open', 'Do not open the browser on start')
		.option(
			'--no-preview',
			'Only sync each save to the cloud draft: no server, no browser, no render'
		)
		.action(async (template: string | undefined, opts) => {
			const { default: chalk } = await import('chalk');
			const controller = new AbortController();
			const stop = () => controller.abort();
			process.on('SIGINT', stop);
			process.on('SIGTERM', stop);
			const preview = opts.preview !== false;
			// Piped (concurrently, a Procfile) nobody can answer: refuse instead.
			const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
			let stoppedSeen = false;

			try {
				if (!preview) checkNoPreviewFlags(template, opts);
				await executeDev(template, {
					preview,
					signal: controller.signal,
					confirmLink: interactive ? confirmLinkPrompt : undefined,
					// Without a terminal a conflict stops the session with the `poli sync` commands.
					resolveConflict: interactive ? conflictPrompt : undefined,
					port: opts.port ? parsePort(opts.port) : undefined,
					data: opts.data,
					open: opts.open !== false,
					// Line-oriented, never carriage-return overwrites: the
					// output has to stay readable when piped through
					// `concurrently` or captured in a log file.
					onEvent: (event) => {
						const ts = new Date().toLocaleTimeString();
						switch (event.type) {
							case 'ready':
								if (event.message) {
									console.log(
										chalk.cyan(`▸ poli dev — ${event.message}`) +
											(event.template ? chalk.dim(` (${event.template})`) : '')
									);
									console.log(
										chalk.dim('  Save a file to re-render. Ctrl-C to stop.')
									);
								} else {
									console.log(chalk.cyan('▸ poli dev - syncing to the cloud draft'));
									console.log(chalk.dim('  Save a file to sync it. Ctrl-C to stop.'));
								}
								break;
							case 'syncing':
								console.log(chalk.dim(`[${ts}] syncing...`));
								break;
							case 'synced':
								console.log(chalk.green(`[${ts}] ✓ synced ${event.message ?? ''}`));
								break;
							case 'paused':
								console.log(
									chalk.yellow(
										`[${ts}] ⏸ not synced, conflict skipped: ${(event.paths ?? []).map(oneLine).join(', ')}`
									)
								);
								break;
							case 'rendered':
								console.log(
									chalk.green(`[${ts}] ✓ rendered ${event.template ?? ''}`)
								);
								break;
							case 'error':
								console.error(chalk.red(`[${ts}] ✗ ${event.message ?? 'error'}`));
								break;
							case 'stopped':
								// Printed last, after any error that stopped it.
								stoppedSeen = true;
								break;
						}
					},
				});
			} catch (err) {
				const message = err instanceof Error ? err.message : 'Dev server failed';
				console.error(chalk.red(message));
				process.exitCode = errorToExitCode(err);
			} finally {
				process.removeListener('SIGINT', stop);
				process.removeListener('SIGTERM', stop);
			}
			if (stoppedSeen) console.log(chalk.dim('Dev server stopped.'));
		});
}
