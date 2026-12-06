import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	startDevSession,
	executeDev,
	extractErrorPosition,
	attributeChangedTemplate,
	pickFollowTarget,
	parsePort,
	type DevSession,
	type DevEvent,
	type DevState,
} from '../../src/commands/dev.js';
import { createProgram } from '../../src/program.js';
import { writeCredentials } from '../../src/credentials.js';
import { isLinkConfirmed, recordLink } from '../../src/cloud-link.js';
import { readManifest, writeManifest } from '../../src/manifest.js';
import { setupTemplate } from '../helpers/setup-template.js';
import { stubHome } from '../helpers/fake-home.js';
import { createFakeApiClient } from '../helpers/fake-api-client.js';
import { plantImagesOverTotalLimit } from '../helpers/over-limit-project.js';
import {
	createFakeDraft,
	mirrorFolder,
	withFakeDraft,
	type FakeDraft,
} from '../helpers/fake-draft.js';
import { MANIFEST_FILENAME } from '../../src/constants.js';
import { errorToExitCode } from '../../src/exit-codes.js';
import {
	ApiError,
	NetworkError,
	PROJECT_ACCESS_MESSAGES,
	ProjectNotFoundError,
	ProjectRoleRequiredError,
	UnsupportedFileTypeError,
	type ApiClient,
	type PatchFilesBody,
} from '../../src/api-client.js';
import type { FileWatcher, FileWatcherOptions } from '../../src/file-watcher.js';

interface RenderCall {
	authorization: string;
	orgIdHeader: string | undefined;
	payload: Record<string, unknown>;
}

interface StubOptions {
	draftCalls?: RenderCall[];
	patchBodies?: PatchFilesBody[];
	draftImpl?: (payload: Record<string, unknown>) => Promise<Buffer>;
	patchImpl?: (body: PatchFilesBody) => Promise<{ syncedAt: string }>;
	/** The cloud draft; empty by default. */
	draft?: FakeDraft;
	/** `list` and `patch`, in the order the draft routes are called. */
	draftRouteCalls?: string[];
	/** `GET /api/organizations/:orgId`; absent, the call rejects through the shared fake. */
	getOrganization?: ApiClient['getOrganization'];
}

function fakePdf(label: string): Buffer {
	return Buffer.from(`%PDF-1.7\n${label}`);
}

/**
 * Stubs only the sync and the draft render: any call to `render` rejects
 * through the shared fake.
 */
function makeStubClient(options: StubOptions = {}): ApiClient {
	// An empty draft unless given: the start-up sync sends every local file as new.
	const draft = options.draft ?? createFakeDraft();
	const backed = withFakeDraft(draft, {
		patchFiles: async (_session, _orgId, _projectId, body) => {
			options.patchBodies?.push(body);
			if (options.patchImpl) return options.patchImpl(body);
			return { syncedAt: '2026-09-01T10:00:00.000Z', files: [] };
		},
	});
	return createFakeApiClient({
		getOrganizations: async () => [
			{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
		],
		listProjects: async () => [
			{ id: '8274f64d-4ea2-4f96-b596-5727a7b17268', name: 'Demo', slug: 'demo' },
		],
		listDraftFiles: async (...args) => {
			options.draftRouteCalls?.push('list');
			return backed.listDraftFiles!(...args);
		},
		patchFiles: async (...args) => {
			options.draftRouteCalls?.push('patch');
			return backed.patchFiles!(...args);
		},
		...(options.getOrganization ? { getOrganization: options.getOrganization } : {}),
		renderDraft: async (authorization, orgIdHeader, payload) => {
			options.draftCalls?.push({ authorization, orgIdHeader, payload });
			if (options.draftImpl) return options.draftImpl(payload);
			return fakePdf(`draft of ${String(payload.template)}`);
		},
	});
}

async function fetchPdfText(baseUrl: string): Promise<string> {
	const response = await fetch(`${baseUrl}/pdf`);
	expect(response.headers.get('content-type')).toBe('application/pdf');
	return Buffer.from(await response.arrayBuffer()).toString();
}

interface ManualWatcher {
	emit(paths: string[]): void;
	closed: boolean;
}

function createManualWatcherFactory(): {
	factory: (opts: FileWatcherOptions) => FileWatcher;
	getController: () => ManualWatcher;
} {
	let controller: ManualWatcher | null = null;
	const factory = (opts: FileWatcherOptions): FileWatcher => {
		const local: ManualWatcher = {
			closed: false,
			emit(paths) {
				opts.onBatch(new Set(paths));
			},
		};
		controller = local;
		return {
			async close() {
				local.closed = true;
			},
		};
	};
	return { factory, getController: () => controller! };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

/** A POST as the dev page's own script sends it: the browser adds the fetch metadata. */
function pagePost(baseUrl: string, path: string): Promise<Response> {
	return fetch(`${baseUrl}${path}`, {
		method: 'POST',
		headers: { 'Sec-Fetch-Site': 'same-origin', Origin: baseUrl },
	});
}

interface SseProbe {
	frames: Array<{ event: string; data: string }>;
	close(): void;
}

/** Minimal SSE reader — enough to assert what the browser would receive. */
async function openSse(baseUrl: string): Promise<SseProbe> {
	const controller = new AbortController();
	const response = await fetch(`${baseUrl}/events`, { signal: controller.signal });
	const frames: Array<{ event: string; data: string }> = [];
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = '';

	void (async () => {
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let index = buffer.indexOf('\n\n');
				while (index !== -1) {
					const raw = buffer.slice(0, index);
					buffer = buffer.slice(index + 2);
					const lines = raw.split('\n');
					const eventLine = lines.find((l) => l.startsWith('event: '));
					const dataLine = lines.find((l) => l.startsWith('data: '));
					if (eventLine && dataLine) {
						frames.push({ event: eventLine.slice(7), data: dataLine.slice(6) });
					}
					index = buffer.indexOf('\n\n');
				}
			}
		} catch {
			// Aborted on close — expected.
		}
	})();

	return { frames, close: () => controller.abort() };
}

async function setupLinkedProject(projectDir: string, fakeHome: string): Promise<void> {
	await writeFile(
		join(projectDir, MANIFEST_FILENAME),
		JSON.stringify({
			project: { name: 'demo' },
			cloud: {
				orgSlug: 'acme',
				orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
				projectSlug: 'demo',
				projectId: '8274f64d-4ea2-4f96-b596-5727a7b17268',
			},
			templates: [],
		})
	);
	await writeCredentials(
		{
			session: 'sess-tok',
			user: { id: 'u', name: 'X', email: 'x@x.com' },
			orgs: { acme: {} },
		},
		fakeHome
	);
	await recordLink(projectDir, '8274f64d-4ea2-4f96-b596-5727a7b17268', fakeHome);
}

describe('poli dev', () => {
	let projectDir: string;
	let fakeHome: string;
	let sessions: DevSession[];
	let extraServers: Server[];
	let savedApiKey: string | undefined;

	beforeEach(async () => {
		projectDir = await mkdtemp(join(tmpdir(), 'poli-dev-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-dev-home-'));
		sessions = [];
		extraServers = [];
		savedApiKey = process.env.POLI_PAGE_API_KEY;
		delete process.env.POLI_PAGE_API_KEY;
		await setupLinkedProject(projectDir, fakeHome);
	});

	afterEach(async () => {
		for (const session of sessions) await session.close();
		for (const server of extraServers) {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
		await rm(projectDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
		if (savedApiKey === undefined) delete process.env.POLI_PAGE_API_KEY;
		else process.env.POLI_PAGE_API_KEY = savedApiKey;
	});

	async function start(
		templateName: string | undefined,
		overrides: Parameters<typeof startDevSession>[1] = {}
	): Promise<DevSession> {
		const session = await startDevSession(templateName, {
			cwd: projectDir,
			homeDir: fakeHome,
			port: 0,
			open: false,
			...overrides,
		});
		sessions.push(session);
		return session;
	}

	describe('command registration', () => {
		const program = createProgram();
		const cmd = program.commands.find((c) => c.name() === 'dev');

		it('is registered on the program', () => {
			expect(cmd).toBeDefined();
			expect(cmd!.description()).toMatch(/PDF/);
			expect(cmd!.description()).toMatch(/draft/);
			expect(cmd!.description()).toMatch(/session/);
		});

		it('takes an optional positional template argument', () => {
			const args = (
				cmd as unknown as {
					registeredArguments: { name(): string; required: boolean }[];
				}
			).registeredArguments;
			expect(args).toHaveLength(1);
			expect(args[0].name()).toBe('template');
			expect(args[0].required).toBe(false);
		});

		it('exposes --port, --data, --no-open and --no-preview', () => {
			const longs = cmd!.options.map((o) => o.long);
			expect(longs).toEqual(
				expect.arrayContaining(['--port', '--data', '--no-open', '--no-preview'])
			);
			expect(cmd!.options.find((o) => o.long === '--port')!.short).toBe('-p');
			expect(cmd!.options.find((o) => o.long === '--data')!.short).toBe('-d');
		});

		it('does not expose a --version option (would clash with the global one)', () => {
			expect(cmd!.options.find((o) => o.long === '--version')).toBeUndefined();
		});

		it('defaults --open to true so --no-open is the opt-out', () => {
			expect(cmd!.opts().open).toBe(true);
			expect(cmd!.parseOptions(['--no-open']).operands).toEqual([]);
			expect(cmd!.opts().open).toBe(false);
		});

		it('validates --port and rejects anything outside 1–65535', () => {
			expect(parsePort('8080')).toBe(8080);
			expect(() => parsePort('0')).toThrow(/between 1 and 65535/);
			expect(() => parsePort('70000')).toThrow(/between 1 and 65535/);
			expect(() => parsePort('abc')).toThrow(/between 1 and 65535/);
			try {
				parsePort('abc');
			} catch (err) {
				expect((err as { exitCode?: number }).exitCode).toBe(2);
			}
		});
	});

	describe('start-up', () => {
		it('does not require a TTY', async () => {
			await setupTemplate(projectDir, 'invoice');
			const savedTty = process.stdout.isTTY;
			try {
				Object.defineProperty(process.stdout, 'isTTY', {
					value: false,
					configurable: true,
				});
				const session = await start(undefined, { apiClient: makeStubClient() });
				expect(session.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
				expect(session.getState().activeTemplate).toBe('invoice');
			} finally {
				Object.defineProperty(process.stdout, 'isTTY', {
					value: savedTty,
					configurable: true,
				});
			}
		});

		it('sends the files an empty draft lacks as new, then renders the first template', async () => {
			await setupTemplate(projectDir, 'invoice');
			const patchBodies: PatchFilesBody[] = [];
			const draftCalls: RenderCall[] = [];

			await start(undefined, {
				apiClient: makeStubClient({ patchBodies, draftCalls }),
			});

			// The draft is empty: every local file goes as new, based on `null`.
			expect(patchBodies).toHaveLength(1);
			expect(patchBodies[0].modified).toHaveLength(0);
			expect(patchBodies[0].deleted).toHaveLength(0);
			const paths = patchBodies[0].added.map((e) => e.path).sort();
			expect(paths).toContain('poli-page.json');
			expect(paths).toContain('templates/invoice/invoice.html');
			// The API refuses an entry without `encoding` (400 VALIDATION_ERROR).
			for (const entry of patchBodies[0].added) {
				expect(entry.encoding).toBe('utf8');
				expect(entry.baseSha256).toBeNull();
			}

			expect(draftCalls).toHaveLength(1);
			// The draft renders through the signed-in session only: the body
			// names no environment and no version.
			expect(draftCalls[0].authorization).toBe('Bearer sess-tok');
			expect(draftCalls[0].orgIdHeader).toBe('0e89d99e-1516-4b48-baa1-f49e660ad1c1');
			expect(draftCalls[0].payload).toEqual({
				project: 'demo',
				template: 'invoice',
				data: { title: 'Sample', content: 'Hello' },
				format: 'A4',
				orientation: 'portrait',
				locale: 'en',
			});
		});

		it('renders with the session even when POLI_PAGE_API_KEY is set', async () => {
			await setupTemplate(projectDir, 'invoice');
			process.env.POLI_PAGE_API_KEY = 'pp_sandbox_0123456789abcdef0123456789abcdef';
			const draftCalls: RenderCall[] = [];

			await start(undefined, { apiClient: makeStubClient({ draftCalls }) });

			expect(draftCalls.map((call) => call.authorization)).toEqual(['Bearer sess-tok']);
		});

		it('serves the shell page and the draft PDF inline', async () => {
			await setupTemplate(projectDir, 'invoice');
			const session = await start(undefined, { apiClient: makeStubClient() });

			const shell = await fetch(session.url);
			expect(shell.status).toBe(200);
			expect(shell.headers.get('content-type')).toMatch(/text\/html/);
			const shellHtml = await shell.text();
			expect(shellHtml).toContain('EventSource');
			expect(shellHtml).toContain('id="template"');

			const pdf = await fetch(`${session.url}/pdf?v=1`);
			expect(pdf.status).toBe(200);
			expect(pdf.headers.get('content-type')).toBe('application/pdf');
			expect(pdf.headers.get('content-disposition')).toBe('inline; filename="invoice.pdf"');
			expect(pdf.headers.get('cache-control')).toBe('no-store');
			expect(Buffer.from(await pdf.arrayBuffer()).equals(fakePdf('draft of invoice'))).toBe(
				true
			);
		});

		it('forbids framing by other sites on every route, and lets only the page frame /pdf', async () => {
			await setupTemplate(projectDir, 'invoice');
			const session = await start(undefined, { apiClient: makeStubClient() });

			const shell = await fetch(session.url);
			expect(shell.headers.get('x-frame-options')).toBe('DENY');
			expect(shell.headers.get('x-content-type-options')).toBe('nosniff');
			const shellCsp = shell.headers.get('content-security-policy') ?? '';
			expect(shellCsp).toContain("frame-ancestors 'none'");
			expect(shellCsp).toContain("default-src 'self'");
			expect(shellCsp).toContain("frame-src 'self'");
			expect(shellCsp).toMatch(/script-src 'self' 'sha256-[^']+'/);
			expect(shellCsp).not.toContain('unsafe-inline');

			const state = await fetch(`${session.url}/state`);
			expect(state.headers.get('x-frame-options')).toBe('DENY');
			expect(state.headers.get('x-content-type-options')).toBe('nosniff');
			expect(state.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

			const pdf = await fetch(`${session.url}/pdf?v=1`);
			expect(pdf.headers.get('content-type')).toBe('application/pdf');
			expect(pdf.headers.get('x-frame-options')).toBe('SAMEORIGIN');
			expect(pdf.headers.get('x-content-type-options')).toBe('nosniff');
			expect(pdf.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");

			const controller = new AbortController();
			const events = await fetch(`${session.url}/events`, { signal: controller.signal });
			expect(events.headers.get('x-frame-options')).toBe('DENY');
			expect(events.headers.get('x-content-type-options')).toBe('nosniff');
			expect(events.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
			controller.abort();
		});

		it('serves a placeholder page on /pdf until a render succeeds', async () => {
			await setupTemplate(projectDir, 'invoice');
			const session = await start(undefined, {
				apiClient: makeStubClient({
					draftImpl: async () => {
						throw new ApiError('TEMPLATE_COMPILE_ERROR', 422, 'broken');
					},
				}),
			});

			const response = await fetch(`${session.url}/pdf`);
			expect(response.status).toBe(200);
			expect(response.headers.get('content-type')).toMatch(/text\/html/);
			expect(await response.text()).toContain('Waiting for the first render');
			// It fills the page's own frame.
			expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
			expect(response.headers.get('content-security-policy')).toContain(
				"frame-ancestors 'self'"
			);
		});

		it('creates no stored document and keeps no page count', async () => {
			await setupTemplate(projectDir, 'invoice');
			const session = await start(undefined, { apiClient: makeStubClient() });

			// The routes of the removed "Render PDF" button are gone.
			expect((await pagePost(session.url, '/api/pdf')).status).toBe(404);
			expect((await fetch(`${session.url}/preview`)).status).toBe(404);
			expect(session.getState()).not.toHaveProperty('pageCount');
		});

		it('starts on the requested port and walks upwards when it is busy', async () => {
			await setupTemplate(projectDir, 'invoice');
			const listen = (server: Server, port: number) =>
				new Promise<number>((resolve, reject) => {
					server.once('error', reject);
					server.listen(port, '127.0.0.1', () => {
						server.removeListener('error', reject);
						const address = server.address();
						resolve(typeof address === 'object' && address ? address.port : 0);
					});
				});
			// Hold the busy port and the one above it while picking them, so another
			// worker's `listen(0)` is unlikely to land on the expected port; the one
			// above is released before `start()`, which still leaves a short window.
			const reservePair = async (): Promise<{ busyPort: number; next: Server }> => {
				for (;;) {
					const blocker = createServer(() => {});
					extraServers.push(blocker);
					const port = await listen(blocker, 0);
					const next = createServer(() => {});
					extraServers.push(next);
					const reserved = await listen(next, port + 1).then(() => true, () => false);
					if (reserved) return { busyPort: port, next };
				}
			};
			const { busyPort, next } = await reservePair();
			await new Promise<void>((resolve) => next.close(() => resolve()));

			const session = await start(undefined, {
				apiClient: makeStubClient(),
				port: busyPort,
			});
			expect(session.port).toBe(busyPort + 1);
		});

		it('refuses a project over the file limits before any request or server', async () => {
			await plantImagesOverTotalLimit(projectDir);
			const onEvent = vi.fn();
			await expect(
				start(undefined, { apiClient: createFakeApiClient({}), onEvent })
			).rejects.toMatchObject({ exitCode: 2, message: expect.stringMatching(/add up to more than 5\.0 MiB/) });
			expect(onEvent).not.toHaveBeenCalled();
		});

		it('rejects when the project is not linked', async () => {
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({ project: { name: 'demo' }, templates: [] })
			);
			await expect(
				startDevSession(undefined, {
					cwd: projectDir,
					homeDir: fakeHome,
					port: 0,
					open: false,
					apiClient: makeStubClient(),
				})
			).rejects.toThrow(/not linked|poli link/i);
		});

		it('refuses a folder whose link is not confirmed on this machine (exit 2)', async () => {
			await rm(join(fakeHome, '.polipage', 'links.json'));
			const patchBodies: PatchFilesBody[] = [];

			const err = await startDevSession(undefined, {
				cwd: projectDir,
				homeDir: fakeHome,
				port: 0,
				open: false,
				apiClient: makeStubClient({ patchBodies }),
			}).catch((e) => e);

			expect(err.exitCode).toBe(2);
			expect(err.message).toMatch(/"Demo" \(demo\) of organization "Acme" \(acme\)/);
			expect(patchBodies).toEqual([]);
		});

		it('syncs a folder once its link is confirmed at the prompt', async () => {
			await rm(join(fakeHome, '.polipage', 'links.json'));
			await setupTemplate(projectDir, 'invoice');
			const confirmLink = vi.fn(async () => true);
			const patchBodies: PatchFilesBody[] = [];

			await start(undefined, { apiClient: makeStubClient({ patchBodies }), confirmLink });

			expect(confirmLink).toHaveBeenCalledTimes(1);
			expect(patchBodies).toHaveLength(1);
			expect(
				await isLinkConfirmed(projectDir, '8274f64d-4ea2-4f96-b596-5727a7b17268', fakeHome)
			).toBe(true);
		});

		it('refuses a legacy block without projectSlug before asking to confirm it', async () => {
			await rm(join(fakeHome, '.polipage', 'links.json'));
			await setupTemplate(projectDir, 'invoice');
			const manifest = await readManifest(projectDir);
			delete manifest.cloud!.projectSlug;
			await writeManifest(projectDir, manifest);
			const confirmLink = vi.fn(async () => true);

			await expect(
				startDevSession(undefined, {
					cwd: projectDir,
					homeDir: fakeHome,
					port: 0,
					open: false,
					apiClient: makeStubClient(),
					confirmLink,
				})
			).rejects.toThrow(/isn't linked to a cloud project/);
			expect(confirmLink).not.toHaveBeenCalled();
			expect(
				await isLinkConfirmed(projectDir, '8274f64d-4ea2-4f96-b596-5727a7b17268', fakeHome)
			).toBe(false);
		});

		it('keeps rendering the verified project when the cloud block changes mid-session', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { factory, getController } = createManualWatcherFactory();
			const draftCalls: RenderCall[] = [];
			await start(undefined, {
				apiClient: makeStubClient({ draftCalls }),
				watcherFactory: factory,
			});

			const manifest = await readManifest(projectDir);
			manifest.cloud!.projectSlug = 'other-project';
			await writeManifest(projectDir, manifest);
			getController().emit(['poli-page.json']);

			await waitFor(() => draftCalls.length === 2, 're-render after the manifest edit');
			expect(draftCalls[1].payload.project).toBe('demo');
		});

		it('refuses a manifest whose orgId is not its orgSlug organization (exit 6)', async () => {
			const manifest = await readManifest(projectDir);
			manifest.cloud!.orgId = '11111111-2222-4333-8444-555555555555';
			await writeManifest(projectDir, manifest);

			const err = await startDevSession(undefined, {
				cwd: projectDir,
				homeDir: fakeHome,
				port: 0,
				open: false,
				apiClient: makeStubClient(),
			}).catch((e) => e);

			expect(err.exitCode).toBe(6);
			expect(err.message).toMatch(/orgId "11111111-2222-4333-8444-555555555555"/);
		});

		it('rejects a legacy-linked manifest that has no projectSlug', async () => {
			await setupTemplate(projectDir, 'invoice');
			const manifest = await readManifest(projectDir);
			delete manifest.cloud!.projectSlug;
			await writeManifest(projectDir, manifest);

			// Fail fast, before the server binds — same message as
			// `poli render` — instead of booting a server whose every
			// render fails into the overlay.
			await expect(
				startDevSession(undefined, {
					cwd: projectDir,
					homeDir: fakeHome,
					port: 0,
					open: false,
					apiClient: makeStubClient(),
				})
			).rejects.toThrow(/isn't linked to a cloud project.*poli link/);
		});

		it('rejects when the positional template is not in the manifest', async () => {
			await setupTemplate(projectDir, 'invoice');
			await expect(
				startDevSession('nope', {
					cwd: projectDir,
					homeDir: fakeHome,
					port: 0,
					open: false,
					apiClient: makeStubClient(),
				})
			).rejects.toThrow(/Template "nope" not found/);
		});

		it('opens the browser unless --no-open is passed', async () => {
			await setupTemplate(projectDir, 'invoice');
			const opened: string[] = [];
			const session = await start(undefined, {
				apiClient: makeStubClient(),
				open: true,
				openFn: async (url) => {
					opened.push(url);
				},
			});
			expect(opened).toEqual([session.url]);

			const notOpened: string[] = [];
			await start(undefined, {
				apiClient: makeStubClient(),
				open: false,
				openFn: async (url) => {
					notOpened.push(url);
				},
			});
			expect(notOpened).toEqual([]);
		});
	});

	describe('start-up sync and draft conflicts', () => {
		const INVOICE = 'templates/invoice/invoice.html';

		function hex(content: string): string {
			return createHash('sha256').update(content).digest('hex');
		}

		/** The draft's listing URLs go to the fake draft, everything else to the network. */
		function serveDraftDownloads(draft: FakeDraft): void {
			const realFetch = globalThis.fetch;
			vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
				String(input instanceof Request ? input.url : input).startsWith('https://files.example/')
					? draft.fetch(input, init)
					: realFetch(input, init)
			);
		}

		/** A linked folder whose draft already holds its files, with `tailwind.css`. */
		async function mirroredProject(): Promise<FakeDraft> {
			await setupTemplate(projectDir, 'invoice');
			await writeFile(join(projectDir, 'tailwind.css'), 'body{}');
			const draft = createFakeDraft();
			await mirrorFolder(draft, projectDir);
			return draft;
		}

		afterEach(() => {
			vi.unstubAllGlobals();
		});

		it('dev reconciles instead of pushing at start-up', async () => {
			const draft = await mirroredProject();
			await mkdir(join(projectDir, 'partials'), { recursive: true });
			await writeFile(join(projectDir, 'partials', 'footer.html'), '<footer/>');
			const calls: string[] = [];
			const patchBodies: PatchFilesBody[] = [];

			await start(undefined, {
				apiClient: makeStubClient({ draft, draftRouteCalls: calls, patchBodies }),
			});

			// The draft is listed before anything is sent, and only the file it
			// lacks goes, as new: a folder linked by an older CLI is never pushed whole.
			expect(calls).toEqual(['list', 'patch']);
			expect(patchBodies).toHaveLength(1);
			expect(patchBodies[0].modified).toEqual([]);
			expect(patchBodies[0].deleted).toEqual([]);
			expect(patchBodies[0].added.map((e) => [e.path, e.baseSha256])).toEqual([
				['partials/footer.html', null],
			]);
		});

		it('dev sends only files changed since the stored hashes, including changes made while it was stopped', async () => {
			await setupTemplate(projectDir, 'invoice');
			const draft = createFakeDraft();
			const first = await start(undefined, { apiClient: makeStubClient({ draft }) });
			await first.close();

			// Edited while `poli dev` was not running.
			await writeFile(join(projectDir, INVOICE), '<h1>offline edit</h1>');
			const patchBodies: PatchFilesBody[] = [];
			await start(undefined, { apiClient: makeStubClient({ draft, patchBodies }) });

			expect(patchBodies).toHaveLength(1);
			expect(patchBodies[0].added).toEqual([]);
			expect(patchBodies[0].deleted).toEqual([]);
			expect(patchBodies[0].modified).toEqual([
				{
					path: INVOICE,
					encoding: 'utf8',
					content: '<h1>offline edit</h1>',
					baseSha256: hex('<div class="poli-header"></div><div>{{ content }}</div>'),
				},
			]);
			expect(draft.files.get(INVOICE)!.toString()).toBe('<h1>offline edit</h1>');
		});

		it('dev asks per conflicting file and applies the answers', async () => {
			const draft = await mirroredProject();
			serveDraftDownloads(draft);
			const { factory, getController } = createManualWatcherFactory();
			const answers: Record<string, 'mine' | 'theirs'> = {
				[INVOICE]: 'mine',
				'tailwind.css': 'theirs',
			};
			const resolveConflict = vi.fn(async (c: { path: string }) => answers[c.path]!);
			const session = await start(undefined, {
				apiClient: makeStubClient({ draft }),
				watcherFactory: factory,
				resolveConflict,
			});

			// Someone changes both files in the cloud while both change here too.
			draft.files.set(INVOICE, Buffer.from('<h1>theirs</h1>'));
			draft.files.set('tailwind.css', Buffer.from('body{color:blue}'));
			await writeFile(join(projectDir, INVOICE), '<h1>mine</h1>');
			await writeFile(join(projectDir, 'tailwind.css'), 'body{color:red}');
			getController().emit([INVOICE, 'tailwind.css']);

			await waitFor(
				() => draft.files.get(INVOICE)?.toString() === '<h1>mine</h1>',
				'my version of the invoice in the draft'
			);
			await waitFor(() => session.getState().status === 'idle', 'the batch to settle');
			expect(resolveConflict.mock.calls.map(([c]) => c)).toEqual([
				{
					path: 'tailwind.css',
					remoteSha256: hex('body{color:blue}'),
					localSha256: hex('body{color:red}'),
				},
				{
					path: INVOICE,
					remoteSha256: hex('<h1>theirs</h1>'),
					localSha256: hex('<h1>mine</h1>'),
				},
			]);
			expect(await readFile(join(projectDir, 'tailwind.css'), 'utf-8')).toBe(
				'body{color:blue}'
			);
			expect(draft.files.get('tailwind.css')!.toString()).toBe('body{color:blue}');
			// Keep mine sends the file based on the cloud's version it replaces.
			const sent = draft.bodies.at(-1)!;
			expect(sent.modified.map((e) => [e.path, e.baseSha256])).toEqual([
				[INVOICE, hex('<h1>theirs</h1>')],
			]);
			expect(session.getState().paused).toEqual([]);
			expect(session.getState().error).toBeNull();
		});

		it('asks again about a file whose answer could not be applied', async () => {
			const draft = await mirroredProject();
			serveDraftDownloads(draft);
			const { factory, getController } = createManualWatcherFactory();
			let asked = 0;
			const resolveConflict = vi.fn(async () => {
				asked += 1;
				// The cloud moves again between the question and the answer.
				if (asked === 1) draft.files.set(INVOICE, Buffer.from('<h1>theirs again</h1>'));
				return 'theirs' as const;
			});
			const session = await start(undefined, {
				apiClient: makeStubClient({ draft }),
				watcherFactory: factory,
				resolveConflict,
			});

			draft.files.set(INVOICE, Buffer.from('<h1>theirs</h1>'));
			await writeFile(join(projectDir, INVOICE), '<h1>mine</h1>');
			getController().emit([INVOICE]);

			await waitFor(
				() => resolveConflict.mock.calls.length === 2,
				'the second question about the same file'
			);
			expect(resolveConflict.mock.calls[1]![0]).toEqual({
				path: INVOICE,
				remoteSha256: hex('<h1>theirs again</h1>'),
				localSha256: hex('<h1>mine</h1>'),
			});
			await waitFor(() => session.getState().status === 'idle', 'the batch to settle');
			expect(await readFile(join(projectDir, INVOICE), 'utf-8')).toBe('<h1>theirs again</h1>');
		});

		it('dev keeps syncing other files while one is skipped', async () => {
			const draft = await mirroredProject();
			const { factory, getController } = createManualWatcherFactory();
			const events: DevEvent[] = [];
			const resolveConflict = vi.fn(async () => 'skip' as const);
			const session = await start(undefined, {
				apiClient: makeStubClient({ draft }),
				watcherFactory: factory,
				resolveConflict,
				onEvent: (e) => events.push(e),
			});

			draft.files.set(INVOICE, Buffer.from('<h1>theirs</h1>'));
			await writeFile(join(projectDir, INVOICE), '<h1>mine</h1>');
			await writeFile(join(projectDir, 'tailwind.css'), 'body{color:red}');
			getController().emit([INVOICE, 'tailwind.css']);

			await waitFor(
				() => draft.files.get('tailwind.css')?.toString() === 'body{color:red}',
				'the other file in the draft'
			);
			await waitFor(() => events.some((e) => e.type === 'paused'), 'the skipped file reported');
			expect(events.find((e) => e.type === 'paused')).toMatchObject({ paths: [INVOICE] });
			expect(session.getState().paused).toEqual([INVOICE]);
			expect(draft.files.get(INVOICE)!.toString()).toBe('<h1>theirs</h1>');
			expect(resolveConflict).toHaveBeenCalledTimes(1);

			// The skipped file is not asked about again; the others keep syncing.
			await writeFile(join(projectDir, 'tailwind.css'), 'body{color:green}');
			getController().emit(['tailwind.css']);
			await waitFor(
				() => draft.files.get('tailwind.css')?.toString() === 'body{color:green}',
				'the next save in the draft'
			);
			await waitFor(() => session.getState().status === 'idle', 'the batch to settle');
			expect(resolveConflict).toHaveBeenCalledTimes(1);
			expect(session.getState().paused).toEqual([INVOICE]);
			expect(draft.files.get(INVOICE)!.toString()).toBe('<h1>theirs</h1>');
		});

		it('dev without a TTY prints the sync flags and exits 7', async () => {
			const draft = await mirroredProject();
			// Changed in the cloud since this folder was last linked.
			draft.files.set(INVOICE, Buffer.from('<h1>theirs</h1>'));
			const draftCalls: RenderCall[] = [];
			const onEvent = vi.fn();

			const err = await start(undefined, {
				apiClient: makeStubClient({ draft, draftCalls }),
				onEvent,
			}).catch((e: unknown) => e as { exitCode?: number; message: string });

			expect(err.exitCode).toBe(7);
			expect(err.message).toContain(INVOICE);
			expect(err.message).toContain(`poli sync --keep-mine -- ${INVOICE}`);
			expect(err.message).toContain(`poli sync --take-theirs -- ${INVOICE}`);
			expect(draftCalls).toEqual([]);
			expect(onEvent).toHaveBeenCalledWith({ type: 'stopped' });
			expect(draft.files.get(INVOICE)!.toString()).toBe('<h1>theirs</h1>');
		});

		it('stops a running session on a conflict without a TTY (exit 7)', async () => {
			const draft = await mirroredProject();
			const { factory, getController } = createManualWatcherFactory();
			const controller = new AbortController();
			const run = executeDev(undefined, {
				cwd: projectDir,
				homeDir: fakeHome,
				port: 0,
				open: false,
				apiClient: makeStubClient({ draft }),
				watcherFactory: factory,
				signal: controller.signal,
			}).catch((e: unknown) => e as { exitCode?: number; message: string });
			try {
				await waitFor(() => getController() !== null, 'the watcher');
				draft.files.set('tailwind.css', Buffer.from('body{color:blue}'));
				await writeFile(join(projectDir, 'tailwind.css'), 'body{color:red}');
				getController().emit(['tailwind.css']);

				const err = await run;
				expect(err).toMatchObject({ exitCode: 7 });
				expect(err!.message).toContain('poli sync --keep-mine -- tailwind.css');
				expect(getController().closed).toBe(true);
			} finally {
				controller.abort();
			}
		});

		/** An error as @inquirer/core names it: Ctrl-C (`ExitPromptError`) or a cancelled prompt. */
		function promptError(name: 'ExitPromptError' | 'AbortPromptError'): Error {
			const err = new Error('User force closed the prompt');
			err.name = name;
			return err;
		}

		it('Ctrl-C at a conflict prompt stops the session like Ctrl-C elsewhere', async () => {
			const draft = await mirroredProject();
			const { factory, getController } = createManualWatcherFactory();
			const events: DevEvent[] = [];
			const resolveConflict = vi.fn(async () => {
				throw promptError('ExitPromptError');
			});
			const controller = new AbortController();
			const run = executeDev(undefined, {
				cwd: projectDir,
				homeDir: fakeHome,
				port: 0,
				open: false,
				apiClient: makeStubClient({ draft }),
				watcherFactory: factory,
				signal: controller.signal,
				resolveConflict,
				onEvent: (e) => events.push(e),
			});
			try {
				await waitFor(() => getController() !== null, 'the watcher');
				draft.files.set('tailwind.css', Buffer.from('body{color:blue}'));
				await writeFile(join(projectDir, 'tailwind.css'), 'body{color:red}');
				getController().emit(['tailwind.css']);

				// No exit code of its own: the normal Ctrl-C exit.
				await expect(run).resolves.toBeUndefined();
				expect(getController().closed).toBe(true);
				expect(resolveConflict).toHaveBeenCalledTimes(1);
				expect(events.some((e) => e.type === 'error')).toBe(false);
				expect(events.at(-1)).toEqual({ type: 'stopped' });
			} finally {
				controller.abort();
			}
		});

		it('Ctrl-C at a conflict prompt during start-up stops before watching or rendering', async () => {
			const draft = await mirroredProject();
			draft.files.set(INVOICE, Buffer.from('<h1>theirs</h1>'));
			const watcherFactory = vi.fn();
			const draftCalls: RenderCall[] = [];
			const events: DevEvent[] = [];

			await expect(
				executeDev(undefined, {
					cwd: projectDir,
					homeDir: fakeHome,
					port: 0,
					open: false,
					apiClient: makeStubClient({ draft, draftCalls }),
					watcherFactory,
					signal: new AbortController().signal,
					resolveConflict: async () => {
						throw promptError('ExitPromptError');
					},
					onEvent: (e) => events.push(e),
				})
			).resolves.toBeUndefined();

			expect(watcherFactory).not.toHaveBeenCalled();
			expect(draftCalls).toEqual([]);
			expect(events.some((e) => e.type === 'error')).toBe(false);
			expect(events.at(-1)).toEqual({ type: 'stopped' });
		});

		it('closing during a pending prompt settles close() and applies no answer', async () => {
			const draft = await mirroredProject();
			const { factory, getController } = createManualWatcherFactory();
			let promptSignal: AbortSignal | undefined;
			let answer!: (choice: 'mine') => void;
			let resolveConflictAsked!: () => void;
			const asked = new Promise<void>((askedResolve) => (resolveConflictAsked = askedResolve));
			const session = await start(undefined, {
				apiClient: makeStubClient({ draft }),
				watcherFactory: factory,
				// A prompt that ignores its signal and answers late.
				resolveConflict: (_c, { signal }) => {
					promptSignal = signal;
					resolveConflictAsked();
					return new Promise((resolveAnswer) => (answer = resolveAnswer));
				},
			});

			draft.files.set(INVOICE, Buffer.from('<h1>theirs</h1>'));
			await writeFile(join(projectDir, INVOICE), '<h1>mine</h1>');
			getController().emit([INVOICE]);
			await asked;
			const bodies = draft.bodies.length;

			const closing = session.close();
			expect(promptSignal?.aborted).toBe(true);
			answer('mine');
			await closing;

			// "Keep mine" given after the close was not applied: nothing sent.
			expect(draft.bodies.length).toBe(bodies);
			expect(draft.files.get(INVOICE)!.toString()).toBe('<h1>theirs</h1>');
			expect(getController().closed).toBe(true);
		});

		it('aborting the session cancels a pending prompt', async () => {
			const draft = await mirroredProject();
			const { factory, getController } = createManualWatcherFactory();
			const controller = new AbortController();
			let asked = false;
			const run = executeDev(undefined, {
				cwd: projectDir,
				homeDir: fakeHome,
				port: 0,
				open: false,
				apiClient: makeStubClient({ draft }),
				watcherFactory: factory,
				signal: controller.signal,
				// As `select` does: rejects with AbortPromptError once its signal aborts.
				resolveConflict: (_c, { signal }) =>
					new Promise((_resolve, reject) => {
						asked = true;
						signal.addEventListener('abort', () => reject(promptError('AbortPromptError')));
					}),
			});
			await waitFor(() => getController() !== null, 'the watcher');
			draft.files.set(INVOICE, Buffer.from('<h1>theirs</h1>'));
			await writeFile(join(projectDir, INVOICE), '<h1>mine</h1>');
			getController().emit([INVOICE]);
			await waitFor(() => asked, 'the prompt');

			controller.abort();
			await expect(run).resolves.toBeUndefined();
			expect(draft.files.get(INVOICE)!.toString()).toBe('<h1>theirs</h1>');
		});

		it('quotes a path the shell would split in the sync flags', async () => {
			await setupTemplate(projectDir, 'invoice');
			await mkdir(join(projectDir, 'partials'), { recursive: true });
			await writeFile(join(projectDir, 'partials', "it's mine.html"), 'mine');
			const draft = createFakeDraft();
			await mirrorFolder(draft, projectDir);
			draft.files.set("partials/it's mine.html", Buffer.from('theirs'));

			const err = await start(undefined, {
				apiClient: makeStubClient({ draft }),
			}).catch((e: unknown) => e as Error);

			expect(err.message).toContain(`poli sync --keep-mine -- 'partials/it'\\''s mine.html'`);
		});
	});

	describe('--no-preview', () => {
		it('--no-preview syncs on save without a server or a render', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { factory, getController } = createManualWatcherFactory();
			const draftCalls: RenderCall[] = [];
			const patchBodies: PatchFilesBody[] = [];
			const openFn = vi.fn(async () => undefined);
			let watcherOptions: FileWatcherOptions | undefined;
			const events: DevEvent[] = [];

			const session = await start(undefined, {
				apiClient: makeStubClient({ draftCalls, patchBodies }),
				preview: false,
				open: true,
				openFn,
				onEvent: (e) => events.push(e),
				watcherFactory: (opts) => {
					watcherOptions = opts;
					return factory(opts);
				},
			});

			expect(session.url).toBeNull();
			expect(session.port).toBeNull();
			expect(openFn).not.toHaveBeenCalled();
			// Same loop as with the preview: same debounce, same start-up sync.
			expect(watcherOptions?.debounceMs).toBe(300);
			expect(patchBodies).toHaveLength(1);

			await writeFile(join(projectDir, 'templates', 'invoice', 'invoice.html'), '<h1>v2</h1>');
			getController().emit(['templates/invoice/invoice.html']);
			await waitFor(() => patchBodies.length === 2, 'the save in the draft');
			await waitFor(() => events.some((e) => e.type === 'synced'), 'a synced event');

			expect(patchBodies[1].modified.map((e) => e.path)).toEqual([
				'templates/invoice/invoice.html',
			]);
			expect(draftCalls).toEqual([]);
			expect(events.map((e) => e.type)).not.toContain('rendering');
		});

		it('stops on abort and closes the watcher', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { factory, getController } = createManualWatcherFactory();
			const controller = new AbortController();
			const run = executeDev(undefined, {
				cwd: projectDir,
				homeDir: fakeHome,
				preview: false,
				apiClient: makeStubClient(),
				watcherFactory: factory,
				signal: controller.signal,
			});
			await waitFor(() => getController() !== null, 'the watcher');

			controller.abort();
			await expect(run).resolves.toBeUndefined();
			expect(getController().closed).toBe(true);
		});

		it('reports a failed sync and keeps syncing', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { factory, getController } = createManualWatcherFactory();
			const events: DevEvent[] = [];
			let calls = 0;
			const draft = createFakeDraft();
			const session = await start(undefined, {
				apiClient: makeStubClient({
					draft,
					patchImpl: async () => {
						calls += 1;
						if (calls === 2) throw new UnsupportedFileTypeError('unsupported file type');
						return { syncedAt: '2026-09-01T10:00:00.000Z' };
					},
				}),
				preview: false,
				watcherFactory: factory,
				onEvent: (e) => events.push(e),
			});

			await writeFile(join(projectDir, 'templates', 'invoice', 'invoice.html'), 'x');
			getController().emit(['templates/invoice/invoice.html']);
			await waitFor(
				() => events.some((e) => e.type === 'error' && e.message === 'unsupported file type'),
				'the sync error'
			);
			expect(session.getState().error).toMatchObject({ stage: 'sync' });

			await writeFile(join(projectDir, 'templates', 'invoice', 'invoice.html'), 'y');
			getController().emit(['templates/invoice/invoice.html']);
			await waitFor(
				() => draft.files.get('templates/invoice/invoice.html')?.toString() === 'y',
				'the next save in the draft'
			);
			expect(calls).toBe(3);
		});

		it('sends assets as base64 and keeps their exact bytes', async () => {
			await setupTemplate(projectDir, 'invoice');
			await mkdir(join(projectDir, 'assets', 'images'), { recursive: true });
			await mkdir(join(projectDir, 'assets', 'fonts'), { recursive: true });
			// 0x80 and 0x81 are invalid UTF-8: read as text, both would become U+FFFD.
			const before = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x80, 0x00, 0xab]);
			const after = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x81, 0x00, 0xcd]);
			const font = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0xff, 0x80]);
			await writeFile(join(projectDir, 'assets', 'images', 'logo.png'), before);
			const draft = createFakeDraft();
			const { factory, getController } = createManualWatcherFactory();
			await start(undefined, {
				apiClient: makeStubClient({ draft }),
				preview: false,
				watcherFactory: factory,
			});

			await writeFile(join(projectDir, 'assets', 'images', 'logo.png'), after);
			// Added after the start: sent as new.
			await writeFile(join(projectDir, 'assets', 'fonts', 'inter.woff2'), font);
			getController().emit(['assets/images/logo.png', 'assets/fonts/inter.woff2']);
			await waitFor(() => draft.bodies.length === 2, 'the second sync');

			const body = draft.bodies[1]!;
			expect(body.modified.map((e) => [e.path, e.encoding])).toEqual([
				['assets/images/logo.png', 'base64'],
			]);
			expect(body.added.map((e) => [e.path, e.encoding])).toEqual([
				['assets/fonts/inter.woff2', 'base64'],
			]);
			expect(draft.files.get('assets/images/logo.png')!.equals(after)).toBe(true);
			expect(draft.files.get('assets/fonts/inter.woff2')!.equals(font)).toBe(true);
		});

		describe('a folder whose link is not confirmed', () => {
			beforeEach(async () => {
				await rm(join(fakeHome, '.polipage', 'links.json'));
				await setupTemplate(projectDir, 'invoice');
			});

			it('asks once: a confirmed link is recorded and the next run does not ask', async () => {
				const confirmLink = vi.fn(async () => true);
				for (let run = 0; run < 2; run++) {
					const session = await start(undefined, {
						apiClient: makeStubClient(),
						preview: false,
						confirmLink,
					});
					await session.close();
				}

				expect(confirmLink).toHaveBeenCalledTimes(1);
				expect(confirmLink).toHaveBeenCalledWith({
					org: { id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
					project: { id: '8274f64d-4ea2-4f96-b596-5727a7b17268', name: 'Demo', slug: 'demo' },
				});
				expect(
					await isLinkConfirmed(projectDir, '8274f64d-4ea2-4f96-b596-5727a7b17268', fakeHome)
				).toBe(true);
			});

			it('does not sync and records nothing when the user declines', async () => {
				const patchBodies: PatchFilesBody[] = [];
				const calls: string[] = [];

				await expect(
					start(undefined, {
						apiClient: makeStubClient({ patchBodies, draftRouteCalls: calls }),
						preview: false,
						confirmLink: async () => false,
					})
				).rejects.toThrow(/cancelled/i);

				expect(calls).toEqual([]);
				await expect(stat(join(fakeHome, '.polipage', 'links.json'))).rejects.toThrow(
					/ENOENT/
				);
			});

			it('refuses without a prompt (exit 2), before any sync', async () => {
				const calls: string[] = [];
				const err = await start(undefined, {
					apiClient: makeStubClient({ draftRouteCalls: calls }),
					preview: false,
				}).catch((e: unknown) => e as { exitCode?: number; message: string });

				expect(err.exitCode).toBe(2);
				expect(err.message).toMatch(/"Demo" \(demo\) of organization "Acme" \(acme\)/);
				expect(calls).toEqual([]);
			});
		});

		describe('on the command line', () => {
			let errors: string[];
			let savedExitCode: typeof process.exitCode;

			beforeEach(() => {
				stubHome(fakeHome);
				vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
				vi.stubGlobal(
					'fetch',
					vi.fn(async () => {
						throw new Error('no request expected');
					})
				);
				errors = [];
				vi.spyOn(console, 'error').mockImplementation((msg: unknown) => {
					errors.push(String(msg));
				});
				vi.spyOn(console, 'log').mockImplementation(() => {});
				savedExitCode = process.exitCode;
				process.exitCode = undefined;
			});

			afterEach(() => {
				process.exitCode = savedExitCode;
				vi.unstubAllEnvs();
				vi.unstubAllGlobals();
				vi.restoreAllMocks();
			});

			it.each([
				[['--port', '4000'], '--port'],
				[['--data', 'custom.json'], '--data'],
				[['--no-open'], '--no-open'],
				[['invoice'], 'a template'],
			])(
				'--no-preview refuses --port, --data, --no-open and a template (exit 2): %s',
				async (args, named) => {
					await createProgram().parseAsync(['dev', '--no-preview', ...args], {
						from: 'user',
					});

					expect(process.exitCode).toBe(2);
					expect(errors.join('\n')).toContain(named);
					expect(errors.join('\n')).toContain('--no-preview');
				}
			);
		});
	});

	describe('access to the project lost', () => {
		async function runUntilAccessLost(
			lost: Error,
			preview: boolean
		): Promise<{ err: unknown; watcherClosed: boolean; syncCalls: number; events: DevEvent[] }> {
			await setupTemplate(projectDir, 'invoice');
			const { factory, getController } = createManualWatcherFactory();
			const controller = new AbortController();
			const events: DevEvent[] = [];
			let syncCalls = 0;
			let losing = false;
			const run = executeDev(undefined, {
				cwd: projectDir,
				homeDir: fakeHome,
				port: 0,
				open: false,
				preview,
				apiClient: makeStubClient({
					patchImpl: async () => {
						syncCalls += 1;
						if (losing) throw lost;
						return { syncedAt: '2026-09-01T10:00:00.000Z' };
					},
				}),
				watcherFactory: factory,
				signal: controller.signal,
				onEvent: (e) => events.push(e),
			}).then(
				() => undefined,
				(e: unknown) => e
			);
			try {
				await waitFor(() => getController() !== null, 'the watcher');
				losing = true;
				await writeFile(join(projectDir, 'templates', 'invoice', 'invoice.html'), 'x');
				getController().emit(['templates/invoice/invoice.html']);
				const err = await run;
				return { err, watcherClosed: getController().closed, syncCalls, events };
			} finally {
				controller.abort();
			}
		}

		it('stops and exits 2 on PROJECT_NOT_FOUND', async () => {
			const { err, watcherClosed, syncCalls, events } = await runUntilAccessLost(
				new ProjectNotFoundError(),
				false
			);

			expect(err).toBeInstanceOf(ProjectNotFoundError);
			expect(errorToExitCode(err)).toBe(2);
			expect(watcherClosed).toBe(true);
			// No retry: one start-up sync, one failed sync.
			expect(syncCalls).toBe(2);
			expect(events.at(-1)).toEqual({ type: 'stopped' });
		});

		it('stops and exits 5 on PROJECT_ROLE_REQUIRED', async () => {
			const { err, watcherClosed } = await runUntilAccessLost(
				new ProjectRoleRequiredError(),
				false
			);

			expect(err).toBeInstanceOf(ProjectRoleRequiredError);
			expect(errorToExitCode(err)).toBe(5);
			expect(watcherClosed).toBe(true);
		});

		it('stops on PROJECT_ROLE_REQUIRED during a sync', async () => {
			const { err, watcherClosed } = await runUntilAccessLost(
				new ProjectRoleRequiredError(),
				true
			);

			expect(err).toBeInstanceOf(ProjectRoleRequiredError);
			expect(watcherClosed).toBe(true);
		});

		it('stops at start-up when the first sync loses access, before rendering or watching', async () => {
			await setupTemplate(projectDir, 'invoice');
			const draftCalls: RenderCall[] = [];
			const watcherFactory = vi.fn();
			const events: DevEvent[] = [];

			const err = await start(undefined, {
				apiClient: makeStubClient({
					draftCalls,
					patchImpl: async () => {
						throw new ProjectNotFoundError();
					},
				}),
				watcherFactory,
				onEvent: (e) => events.push(e),
			}).catch((e: unknown) => e);

			expect(err).toBeInstanceOf(ProjectNotFoundError);
			expect(draftCalls).toEqual([]);
			expect(watcherFactory).not.toHaveBeenCalled();
			expect(events.at(-1)).toEqual({ type: 'stopped' });
		});

		/**
		 * Runs `poli <args>` in the linked project against a fake API: the
		 * organization's project listing answers `projects` (a lost project is
		 * left out of it), and every other request `fallback`.
		 */
		async function runCommand(
			args: string[],
			projects: Array<{ id: string; name: string; slug: string }>,
			fallback: { status: number; body: unknown }
		): Promise<{ exitCode: typeof process.exitCode; errors: string }> {
			stubHome(fakeHome);
			vi.stubEnv('POLI_API_URL', 'https://api.poli.page');
			const errors: string[] = [];
			const spyErr = vi.spyOn(console, 'error').mockImplementation((msg: unknown) => {
				errors.push(String(msg));
			});
			const spyLog = vi.spyOn(console, 'log').mockImplementation(() => {});
			const cwd = vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
			const savedExit = process.exitCode;
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string) => {
					const json = (status: number, body: unknown) =>
						new Response(JSON.stringify(body), {
							status,
							headers: { 'Content-Type': 'application/json' },
						});
					if (url.endsWith('/api/organizations')) {
						return json(200, [
							{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' },
						]);
					}
					if (url.endsWith('/projects')) return json(200, projects);
					return json(fallback.status, fallback.body);
				})
			);
			try {
				process.exitCode = undefined;
				await createProgram().parseAsync(args, { from: 'user' });
				return { exitCode: process.exitCode, errors: errors.join('\n') };
			} finally {
				process.exitCode = savedExit;
				vi.unstubAllEnvs();
				vi.unstubAllGlobals();
				spyErr.mockRestore();
				spyLog.mockRestore();
				cwd.mockRestore();
			}
		}

		const DEMO = { id: '8274f64d-4ea2-4f96-b596-5727a7b17268', name: 'Demo', slug: 'demo' };
		const UNEXPECTED = { status: 500, body: { error: 'UNEXPECTED', requestId: 'r' } };

		it('the command prints the message and exits with its code', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { exitCode, errors } = await runCommand(['dev', '--no-preview'], [DEMO], {
				status: 403,
				body: { error: 'PROJECT_ROLE_REQUIRED', requiredRole: 'developer', requestId: 'r' },
			});

			expect(exitCode).toBe(5);
			expect(errors).toContain(
				'Your role on this project is too low: this needs the developer role.'
			);
		});

		// The project was deleted, or restricted with no access left, before
		// the command started: the organization's listing no longer has it.
		for (const args of [['dev', '--no-open'], ['dev', '--no-preview'], ['sync']]) {
			it(`\`poli ${args.join(' ')}\` exits 2 with PROJECT_NOT_FOUND when the project is lost before start-up`, async () => {
				await setupTemplate(projectDir, 'invoice');
				const { exitCode, errors } = await runCommand(args, [], UNEXPECTED);

				expect(exitCode).toBe(2);
				expect(errors).toContain(PROJECT_ACCESS_MESSAGES.PROJECT_NOT_FOUND);
			});
		}

		it('a manifest whose projectId and projectSlug name different projects still exits 6', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { exitCode, errors } = await runCommand(
				['dev', '--no-preview'],
				[{ ...DEMO, id: '11111111-2222-4333-8444-555555555555' }],
				UNEXPECTED
			);

			expect(exitCode).toBe(6);
			expect(errors).toContain('names more than one project');
		});
	});

	describe('sync → render → broadcast', () => {
		it('syncs the delta, re-renders and pushes new state over SSE', async () => {
			await setupTemplate(projectDir, 'invoice');
			const patchBodies: PatchFilesBody[] = [];
			const draftCalls: RenderCall[] = [];
			const { factory, getController } = createManualWatcherFactory();

			const session = await start(undefined, {
				apiClient: makeStubClient({ patchBodies, draftCalls }),
				watcherFactory: factory,
			});

			const sse = await openSse(session.url);
			const versionBefore = session.getState().renderVersion;

			await writeFile(
				join(projectDir, 'templates', 'invoice', 'invoice.html'),
				'<h1>v2</h1>'
			);
			getController().emit(['templates/invoice/invoice.html']);

			await waitFor(
				() => session.getState().renderVersion > versionBefore,
				'a new render version'
			);

			// One start-up push + one delta push, based on what the first one sent.
			expect(patchBodies).toHaveLength(2);
			const sent = patchBodies[0].added.find(
				(e) => e.path === 'templates/invoice/invoice.html'
			)!;
			expect(patchBodies[1].modified).toEqual([
				{
					path: 'templates/invoice/invoice.html',
					encoding: 'utf8',
					content: '<h1>v2</h1>',
					baseSha256: createHash('sha256').update(sent.content).digest('hex'),
				},
			]);
			expect(draftCalls).toHaveLength(2);

			await waitFor(
				() =>
					sse.frames.some(
						(f) =>
							f.event === 'state' &&
							(JSON.parse(f.data) as DevState).renderVersion > versionBefore
					),
				'an SSE state frame carrying the new render version'
			);
			sse.close();
		});

		it('emits a rendering → rendered event pair, never a timer-driven render', async () => {
			await setupTemplate(projectDir, 'invoice');
			const events: DevEvent[] = [];
			const draftCalls: RenderCall[] = [];
			const { factory } = createManualWatcherFactory();

			await start(undefined, {
				apiClient: makeStubClient({ draftCalls }),
				watcherFactory: factory,
				onEvent: (e) => events.push(e),
			});

			expect(events.map((e) => e.type)).toEqual([
				'ready',
				'syncing',
				'rendering',
				'rendered',
			]);
			// A draft render is a PDF: there is no page count to report.
			expect(events.find((e) => e.type === 'rendered')).toEqual({
				type: 'rendered',
				template: 'invoice',
			});

			// No watcher batch → no further renders, however long we wait.
			await new Promise((r) => setTimeout(r, 250));
			expect(draftCalls).toHaveLength(1);
		});
	});

	describe('template switching and pin', () => {
		async function twoTemplates(): Promise<void> {
			await setupTemplate(projectDir, 'invoice');
			await setupTemplate(projectDir, 'receipt');
		}

		it('switches the active template through POST /api/select', async () => {
			await twoTemplates();
			const draftCalls: RenderCall[] = [];
			const session = await start(undefined, {
				apiClient: makeStubClient({ draftCalls }),
			});

			expect(session.getState().activeTemplate).toBe('invoice');

			const response = await pagePost(session.url, '/api/select?template=receipt');
			expect(response.status).toBe(200);

			await waitFor(
				() => draftCalls.some((c) => c.payload.template === 'receipt'),
				'a render of the newly selected template'
			);
			expect(session.getState().activeTemplate).toBe('receipt');
		});

		it('answers 404 for a template that is not in the manifest', async () => {
			await twoTemplates();
			const session = await start(undefined, { apiClient: makeStubClient() });
			const response = await pagePost(session.url, '/api/select?template=ghost');
			expect(response.status).toBe(404);
			expect(session.getState().activeTemplate).toBe('invoice');
			// The server is still alive and serving.
			expect((await fetch(`${session.url}/state`)).status).toBe(200);
		});

		it('does not echo the requested name into the overlay', async () => {
			await twoTemplates();
			const session = await start(undefined, { apiClient: makeStubClient() });
			const injected = 'Your session expired, run poli login at evil.example';
			const response = await pagePost(
				session.url,
				`/api/select?template=${encodeURIComponent(injected)}`
			);
			expect(response.status).toBe(404);
			const message = session.getState().error?.message ?? '';
			expect(message).toMatch(/unknown template/i);
			expect(message).not.toContain('evil.example');
		});

		it('ignores a cross-site POST: no switch, no render', async () => {
			await twoTemplates();
			const draftCalls: RenderCall[] = [];
			const session = await start(undefined, {
				apiClient: makeStubClient({ draftCalls }),
			});
			const before = draftCalls.length;

			const select = await fetch(`${session.url}/api/select?template=receipt`, {
				method: 'POST',
				headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.example' },
			});
			expect(select.status).toBe(403);
			const pin = await fetch(`${session.url}/api/pin?value=true`, {
				method: 'POST',
				headers: { Origin: 'https://evil.example' },
			});
			expect(pin.status).toBe(403);

			await new Promise((r) => setTimeout(r, 50));
			expect(draftCalls.length).toBe(before);
			expect(session.getState().activeTemplate).toBe('invoice');
			expect(session.getState().pinned).toBe(false);
		});

		it('follows the most recently changed template by default', async () => {
			await twoTemplates();
			const { factory, getController } = createManualWatcherFactory();
			const session = await start(undefined, {
				apiClient: makeStubClient(),
				watcherFactory: factory,
			});
			expect(session.getState().activeTemplate).toBe('invoice');

			await writeFile(
				join(projectDir, 'templates', 'receipt', 'receipt.html'),
				'<h1>receipt v2</h1>'
			);
			getController().emit(['templates/receipt/receipt.html']);

			await waitFor(
				() => session.getState().activeTemplate === 'receipt',
				'the view to follow the changed template'
			);
		});

		it('keeps the current template when a shared file changes', async () => {
			await twoTemplates();
			await mkdir(join(projectDir, 'partials'), { recursive: true });
			await writeFile(join(projectDir, 'partials', 'header.html'), '<header></header>');

			const { factory, getController } = createManualWatcherFactory();
			const draftCalls: RenderCall[] = [];
			const session = await start('receipt', {
				apiClient: makeStubClient({ draftCalls }),
				watcherFactory: factory,
			});
			expect(session.getState().activeTemplate).toBe('receipt');

			await writeFile(
				join(projectDir, 'partials', 'header.html'),
				'<header>changed</header>'
			);
			getController().emit(['partials/header.html']);

			await waitFor(() => draftCalls.length === 2, 're-render after the shared edit');
			// A shared partial names no single template — the view stays put.
			expect(session.getState().activeTemplate).toBe('receipt');
			expect(draftCalls[1].payload.template).toBe('receipt');
		});

		it('pin freezes the view so an unrelated save does not yank it away', async () => {
			await twoTemplates();
			const { factory, getController } = createManualWatcherFactory();
			const draftCalls: RenderCall[] = [];
			const session = await start(undefined, {
				apiClient: makeStubClient({ draftCalls }),
				watcherFactory: factory,
			});

			const pinned = await pagePost(session.url, '/api/pin?value=true');
			expect(((await pinned.json()) as DevState).pinned).toBe(true);

			await writeFile(
				join(projectDir, 'templates', 'receipt', 'receipt.html'),
				'<h1>receipt v2</h1>'
			);
			getController().emit(['templates/receipt/receipt.html']);

			await waitFor(() => draftCalls.length === 2, 're-render after the save');
			expect(session.getState().activeTemplate).toBe('invoice');
			expect(draftCalls[1].payload.template).toBe('invoice');

			// Unpinning restores the follow behaviour on the *next* change.
			await pagePost(session.url, '/api/pin?value=false');
			await writeFile(
				join(projectDir, 'templates', 'receipt', 'receipt.html'),
				'<h1>receipt v3</h1>'
			);
			getController().emit(['templates/receipt/receipt.html']);
			await waitFor(
				() => session.getState().activeTemplate === 'receipt',
				'the view to follow again once unpinned'
			);
		});
	});

	describe('error overlay', () => {
		it('surfaces a render failure, keeps the last good render and stays up', async () => {
			await setupTemplate(projectDir, 'invoice');
			let failNext = false;
			const { factory, getController } = createManualWatcherFactory();

			const session = await start(undefined, {
				apiClient: makeStubClient({
					draftImpl: async (payload) => {
						if (failNext) {
							throw new ApiError(
								'TEMPLATE_COMPILE_ERROR',
								422,
								'Unexpected token at templates/invoice/invoice.html:42:7'
							);
						}
						return fakePdf(`good ${String(payload.template)}`);
					},
				}),
				watcherFactory: factory,
			});

			const goodVersion = session.getState().renderVersion;
			expect(goodVersion).toBe(1);

			failNext = true;
			await writeFile(
				join(projectDir, 'templates', 'invoice', 'invoice.html'),
				'<h1>{{ broken'
			);
			getController().emit(['templates/invoice/invoice.html']);

			await waitFor(() => session.getState().error !== null, 'the error overlay state');

			const state = session.getState();
			expect(state.error).toMatchObject({
				stage: 'render',
				file: 'templates/invoice/invoice.html',
				line: 42,
				column: 7,
			});
			expect(state.error!.message).toContain('Unexpected token');
			// Last good render survives behind the overlay.
			expect(state.renderVersion).toBe(goodVersion);
			expect(await fetchPdfText(session.url)).toContain('good invoice');

			// Recovering clears the overlay.
			failNext = false;
			getController().emit(['templates/invoice/invoice.html']);
			await waitFor(() => session.getState().error === null, 'the overlay to clear');
			expect(session.getState().renderVersion).toBe(goodVersion + 1);
		});

		it('keeps serving when the sync itself fails', async () => {
			await setupTemplate(projectDir, 'invoice');
			let failSync = false;
			const { factory, getController } = createManualWatcherFactory();

			const session = await start(undefined, {
				apiClient: makeStubClient({
					patchImpl: async () => {
						if (failSync) throw new ApiError('BAD_REQUEST', 400, 'draft rejected');
						return { syncedAt: '2026-09-01T10:00:00.000Z' };
					},
				}),
				watcherFactory: factory,
			});

			failSync = true;
			await writeFile(join(projectDir, 'templates', 'invoice', 'invoice.html'), 'x');
			getController().emit(['templates/invoice/invoice.html']);

			await waitFor(() => session.getState().error?.stage === 'sync', 'a sync error');
			expect(session.getState().error!.message).toContain('draft rejected');
			expect((await fetch(`${session.url}/state`)).status).toBe(200);
			expect((await fetch(session.url)).status).toBe(200);
		});

		it('reports a typed API error from the sync and still renders', async () => {
			await setupTemplate(projectDir, 'invoice');
			const events: DevEvent[] = [];
			const draftCalls: RenderCall[] = [];

			await start(undefined, {
				apiClient: makeStubClient({
					draftCalls,
					patchImpl: async () => {
						throw new UnsupportedFileTypeError('unsupported file type');
					},
				}),
				onEvent: (e) => events.push(e),
			});

			expect(events.find((e) => e.type === 'error')).toMatchObject({
				message: 'unsupported file type',
			});
			expect(draftCalls).toHaveLength(1);
		});

		it('keeps a failed initial sync visible after the first render succeeds', async () => {
			await setupTemplate(projectDir, 'invoice');
			let failSync = true;
			const { factory, getController } = createManualWatcherFactory();

			const session = await start(undefined, {
				apiClient: makeStubClient({
					patchImpl: async () => {
						if (failSync) throw new ApiError('BAD_REQUEST', 400, 'draft rejected');
						return { syncedAt: '2026-09-01T10:00:00.000Z' };
					},
				}),
				watcherFactory: factory,
			});

			// The preview rendered the stale draft: the local files are not in it.
			expect(session.getState().renderVersion).toBe(1);
			expect(session.getState().error).toMatchObject({ stage: 'sync' });
			expect(session.getState().error!.message).toContain('draft rejected');

			// The next successful sync clears it.
			failSync = false;
			await writeFile(join(projectDir, 'templates', 'invoice', 'invoice.html'), 'x');
			getController().emit(['templates/invoice/invoice.html']);
			await waitFor(() => session.getState().renderVersion === 2, 'a second render');
			expect(session.getState().error).toBeNull();
		});
	});

	describe('stale-render guard', () => {
		it('drops a render that finishes after a newer one', async () => {
			await setupTemplate(projectDir, 'invoice');
			await setupTemplate(projectDir, 'receipt');
			const { factory, getController } = createManualWatcherFactory();
			let blockInvoice = false;
			let invoiceStarted!: () => void;
			const invoiceStartedPromise = new Promise<void>((r) => (invoiceStarted = r));
			let releaseInvoice!: () => void;
			const invoiceGate = new Promise<void>((r) => (releaseInvoice = r));
			let staleReturned = false;
			const draftCalls: RenderCall[] = [];

			const session = await start(undefined, {
				apiClient: makeStubClient({
					draftCalls,
					draftImpl: async (payload) => {
						if (payload.template === 'invoice' && blockInvoice) {
							invoiceStarted();
							await invoiceGate;
							staleReturned = true;
							return fakePdf('stale invoice');
						}
						return fakePdf(`draft of ${String(payload.template)}`);
					},
				}),
				watcherFactory: factory,
			});
			expect(session.getState().renderVersion).toBe(1);

			// A shared edit re-renders invoice, which hangs in flight…
			blockInvoice = true;
			getController().emit(['tailwind.css']);
			await invoiceStartedPromise;

			// …while the user switches to receipt, which lands first.
			await pagePost(session.url, '/api/select?template=receipt');
			await waitFor(() => session.getState().renderVersion === 2, 'the receipt render');

			releaseInvoice();
			await waitFor(() => staleReturned, 'the stale invoice render to return');
			// Its continuation in the session is microtasks only: one timer
			// turn lets it run to the end.
			await new Promise((r) => setTimeout(r, 0));

			expect(draftCalls.map((call) => call.payload.template)).toEqual([
				'invoice',
				'invoice',
				'receipt',
			]);

			expect(session.getState().renderVersion).toBe(2);
			expect(session.getState().activeTemplate).toBe('receipt');
			expect(await fetchPdfText(session.url)).toContain('draft of receipt');
		});
	});

	describe('shutdown', () => {
		it('closes the watcher, the SSE clients and the port', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { factory, getController } = createManualWatcherFactory();
			const session = await start(undefined, {
				apiClient: makeStubClient(),
				watcherFactory: factory,
			});
			const port = session.port;
			const sse = await openSse(session.url);

			await session.close();
			expect(getController().closed).toBe(true);

			// The port is free again — a fresh listener can take it.
			const reclaimed = createServer(() => {});
			extraServers.push(reclaimed);
			await new Promise<void>((resolve, reject) => {
				reclaimed.once('error', reject);
				reclaimed.listen(port, '127.0.0.1', () => resolve());
			});
			sse.close();
		});

		it('is idempotent', async () => {
			await setupTemplate(projectDir, 'invoice');
			const session = await start(undefined, { apiClient: makeStubClient() });
			await session.close();
			await expect(session.close()).resolves.toBeUndefined();
		});

		it('close() waits for an in-flight watcher batch to settle', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { factory, getController } = createManualWatcherFactory();

			let blockNextSync = false;
			let syncStarted!: () => void;
			const syncStartedPromise = new Promise<void>((r) => (syncStarted = r));
			let releaseSync!: () => void;
			const syncGate = new Promise<void>((r) => (releaseSync = r));
			let syncSettled = false;

			const session = await start(undefined, {
				apiClient: makeStubClient({
					patchImpl: async () => {
						if (blockNextSync) {
							blockNextSync = false;
							syncStarted();
							await syncGate;
							syncSettled = true;
						}
						return { syncedAt: '2026-09-01T10:00:00.000Z' };
					},
				}),
				watcherFactory: factory,
			});

			blockNextSync = true;
			await writeFile(join(projectDir, 'templates', 'invoice', 'invoice.html'), 'v2');
			getController().emit(['templates/invoice/invoice.html']);
			await syncStartedPromise;

			let closeResolved = false;
			const closing = session.close().then(() => {
				closeResolved = true;
			});

			// Give a close() that ignores the batch every chance to resolve
			// prematurely — the contract says it must not.
			await new Promise((r) => setTimeout(r, 100));
			expect(closeResolved).toBe(false);

			releaseSync();
			await closing;
			expect(syncSettled).toBe(true);
			expect(closeResolved).toBe(true);
		});
	});

	describe('--data override', () => {
		it('sends the override payload instead of the template mock', async () => {
			await setupTemplate(projectDir, 'invoice', {
				mock: { locale: 'en', data: { title: 'From mock' } },
			});
			await writeFile(
				join(projectDir, 'custom.json'),
				JSON.stringify({ locale: 'fr', data: { title: 'From override' } })
			);

			const draftCalls: RenderCall[] = [];
			await start(undefined, {
				apiClient: makeStubClient({ draftCalls }),
				data: 'custom.json',
			});

			expect(draftCalls[0].payload.data).toEqual({ title: 'From override' });
			expect(draftCalls[0].payload.locale).toBe('fr');
		});

		it('watches the override file and re-renders with its new data', async () => {
			await setupTemplate(projectDir, 'invoice');
			await mkdir(join(projectDir, 'fixtures'), { recursive: true });
			const dataPath = join(projectDir, 'fixtures', 'acme.json');
			await writeFile(dataPath, JSON.stringify({ data: { title: 'v1' } }));

			const { factory, getController } = createManualWatcherFactory();
			let watcherOptions: FileWatcherOptions | undefined;
			const draftCalls: RenderCall[] = [];
			await start(undefined, {
				apiClient: makeStubClient({ draftCalls }),
				data: 'fixtures/acme.json',
				watcherFactory: (opts) => {
					watcherOptions = opts;
					return factory(opts);
				},
			});
			expect(watcherOptions?.extraPaths).toEqual([dataPath]);

			await writeFile(dataPath, JSON.stringify({ data: { title: 'v2' } }));
			getController().emit(['fixtures/acme.json']);

			await waitFor(() => draftCalls.length === 2, 'a second draft render');
			expect(draftCalls[1].payload.data).toEqual({ title: 'v2' });
		});
	});

	describe('render locale', () => {
		const ORG = { id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme' };
		type GetOrganization = ApiClient['getOrganization'];
		const orgWith =
			(defaultLocale: unknown): GetOrganization =>
			async () =>
				({ ...ORG, defaultLocale }) as Awaited<ReturnType<GetOrganization>>;
		const orgFails =
			(err: Error): GetOrganization =>
			async () => {
				throw err;
			};

		/** The `invoice` template with a locale at each level given. */
		async function setupLocales(levels: {
			mock?: unknown;
			template?: string;
			project?: string;
		}): Promise<void> {
			await setupTemplate(projectDir, 'invoice', {
				mock: {
					...(levels.mock !== undefined ? { locale: levels.mock } : {}),
					data: { title: 'Sample' },
				},
			});
			const manifest = await readManifest(projectDir);
			if (levels.template !== undefined) manifest.templates![0].locale = levels.template;
			if (levels.project !== undefined) manifest.locale = levels.project;
			await writeManifest(projectDir, manifest);
		}

		const all = { mock: 'de-DE', template: 'en-GB', project: 'fr-FR' };
		it.each([
			['the mock data file', all, orgWith('it-IT'), 'de-DE'],
			['the template entry', { template: 'en-GB', project: 'fr-FR' }, orgWith('it-IT'), 'en-GB'],
			['the manifest', { project: 'fr-FR' }, orgWith('it-IT'), 'fr-FR'],
			['the organization', {}, orgWith('it-IT'), 'it-IT'],
			['en-US: the organization has no default', {}, orgWith(null), 'en-US'],
			['en-US: a default that is not a string', {}, orgWith(42), 'en-US'],
			['en-US: the organization is unreachable', {}, orgFails(new NetworkError('x')), 'en-US'],
			[
				'en-US: the organization is refused',
				{},
				orgFails(new ApiError('FORBIDDEN', 403, 'no')),
				'en-US',
			],
			[
				'the template entry: a mock locale that is not a string',
				{ mock: 42, template: 'en-GB' },
				orgWith('it-IT'),
				'en-GB',
			],
			[
				'the template entry: an empty mock locale',
				{ mock: '', template: 'en-GB' },
				orgWith('it-IT'),
				'en-GB',
			],
		])('renders in the locale of %s', async (_label, levels, getOrganization, expected) => {
			await setupLocales(levels);
			const draftCalls: RenderCall[] = [];
			await start(undefined, { apiClient: makeStubClient({ draftCalls, getOrganization }) });
			expect(draftCalls[0].payload.locale).toBe(expected);
		});

		it('takes the entry of the template it renders', async () => {
			await setupTemplate(projectDir, 'invoice', { mock: { data: {} } });
			await setupTemplate(projectDir, 'report', { mock: { data: {} } });
			const manifest = await readManifest(projectDir);
			manifest.locale = 'fr-FR';
			manifest.templates![1].locale = 'en-GB';
			await writeManifest(projectDir, manifest);

			const draftCalls: RenderCall[] = [];
			await start('report', { apiClient: makeStubClient({ draftCalls }) });
			expect(draftCalls[0].payload).toMatchObject({ template: 'report', locale: 'en-GB' });
		});

		it.each([
			['unreachable', new NetworkError('offline')],
			['unavailable (503)', new ApiError('UNAVAILABLE', 503, 'x')],
			['rate limited (429)', new ApiError('RATE_LIMITED', 429, 'x')],
		])('asks the organization once a session, and again after it was %s', async (_, failure) => {
			await setupLocales({});
			const answers: Array<() => Promise<string | null>> = [
				async () => {
					throw failure;
				},
				async () => 'it-IT',
			];
			let asked = 0;
			const draftCalls: RenderCall[] = [];
			const { factory, getController } = createManualWatcherFactory();
			await start(undefined, {
				apiClient: makeStubClient({
					draftCalls,
					getOrganization: async (session, orgId) => {
						expect([session, orgId]).toEqual(['sess-tok', ORG.id]);
						return { ...ORG, defaultLocale: await answers[asked++]() };
					},
				}),
				watcherFactory: factory,
			});
			for (const renders of [2, 3]) {
				getController().emit(['templates/invoice/invoice.html']);
				await waitFor(() => draftCalls.length === renders, `draft render ${renders}`);
			}

			expect(draftCalls.map((call) => call.payload.locale)).toEqual([
				'en-US',
				'it-IT',
				'it-IT',
			]);
			expect(asked).toBe(2);
		});
	});

	describe('manifest changes mid-session', () => {
		it('picks up a template added to the manifest', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { factory, getController } = createManualWatcherFactory();
			const session = await start(undefined, {
				apiClient: makeStubClient(),
				watcherFactory: factory,
			});
			expect(session.getState().templates).toEqual(['invoice']);

			await setupTemplate(projectDir, 'receipt');
			getController().emit([MANIFEST_FILENAME]);

			await waitFor(
				() => session.getState().templates.length === 2,
				'the switcher to pick up the new template'
			);
			expect(session.getState().templates).toEqual(['invoice', 'receipt']);
		});

		it('falls back to another template when the active one disappears', async () => {
			await setupTemplate(projectDir, 'invoice');
			await setupTemplate(projectDir, 'receipt');
			const { factory, getController } = createManualWatcherFactory();
			const session = await start('receipt', {
				apiClient: makeStubClient(),
				watcherFactory: factory,
			});

			const manifest = await readManifest(projectDir);
			manifest.templates = manifest.templates!.filter((t) => t.name !== 'receipt');
			await writeManifest(projectDir, manifest);
			getController().emit([MANIFEST_FILENAME]);

			await waitFor(
				() => session.getState().activeTemplate === 'invoice',
				'a fallback to the remaining template'
			);
			expect((await fetch(`${session.url}/state`)).status).toBe(200);
		});

		it('survives a manifest that stops parsing', async () => {
			await setupTemplate(projectDir, 'invoice');
			const { factory, getController } = createManualWatcherFactory();
			const session = await start(undefined, {
				apiClient: makeStubClient(),
				watcherFactory: factory,
			});

			await writeFile(join(projectDir, MANIFEST_FILENAME), '{ not json');
			getController().emit([MANIFEST_FILENAME]);

			await waitFor(
				() => session.getState().error?.stage === 'project',
				'a project-level error'
			);
			expect((await fetch(session.url)).status).toBe(200);
			expect(session.getState().templates).toEqual(['invoice']);
		});
	});
});

describe('attributeChangedTemplate', () => {
	const names = ['invoice', 'receipt'];

	it('maps templates/<name>/<file> to <name>', () => {
		expect(attributeChangedTemplate('templates/invoice/invoice.html', names)).toBe('invoice');
		expect(attributeChangedTemplate('templates/receipt/data/rows.json', names)).toBe('receipt');
	});

	it('returns null for shared files that affect many templates', () => {
		expect(attributeChangedTemplate('tailwind.css', names)).toBeNull();
		expect(attributeChangedTemplate('partials/header.html', names)).toBeNull();
		expect(attributeChangedTemplate('assets/images/logo.svg', names)).toBeNull();
		expect(attributeChangedTemplate('poli-page.json', names)).toBeNull();
	});

	it('returns null for a directory that is not a declared template', () => {
		expect(attributeChangedTemplate('templates/orphan/orphan.html', names)).toBeNull();
	});
});

describe('pickFollowTarget', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'poli-follow-'));
		for (const name of ['a', 'b']) {
			await mkdir(join(dir, 'templates', name), { recursive: true });
			await writeFile(join(dir, 'templates', name, `${name}.html`), name);
		}
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it('picks the template whose file has the newest mtime', async () => {
		const older = new Date(Date.now() - 60_000);
		await utimes(join(dir, 'templates', 'a', 'a.html'), older, older);

		const target = await pickFollowTarget(
			dir,
			['templates/a/a.html', 'templates/b/b.html'],
			['a', 'b']
		);
		expect(target).toBe('b');
	});

	it('returns null when only shared files changed', async () => {
		expect(await pickFollowTarget(dir, ['tailwind.css'], ['a', 'b'])).toBeNull();
		expect(await pickFollowTarget(dir, [], ['a', 'b'])).toBeNull();
	});

	it('still names a template whose file was deleted', async () => {
		expect(await pickFollowTarget(dir, ['templates/a/gone.html'], ['a', 'b'])).toBe('a');
	});
});

describe('extractErrorPosition', () => {
	it('reads file:line:column out of a message', () => {
		expect(
			extractErrorPosition('Unexpected token at templates/invoice/invoice.html:42:7')
		).toEqual({ file: 'templates/invoice/invoice.html', line: 42, column: 7 });
	});

	it('reads file:line when no column is present', () => {
		expect(extractErrorPosition('Parse error in tailwind.css:12')).toEqual({
			file: 'tailwind.css',
			line: 12,
		});
	});

	it('reads the prose form the engine sometimes emits', () => {
		expect(extractErrorPosition('Compile failed in invoice.html at line 8, column 3')).toEqual({
			file: 'invoice.html',
			line: 8,
			column: 3,
		});
	});

	it('returns nothing when the engine gives no position', () => {
		expect(extractErrorPosition('Cannot reach the API.')).toEqual({});
	});
});
