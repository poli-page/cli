import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeInit } from '../../src/commands/init.js';
import { executePreview } from '../../src/commands/preview.js';
import { setupTemplate } from '../helpers/setup-template.js';
import { createFakeApiClient } from '../helpers/fake-api-client.js';
import { testApiKey } from '../helpers/api-key.js';
import { seedSession } from '../helpers/session.js';
import { readManifest, writeManifest } from '../../src/manifest.js';
import { errorToExitCode } from '../../src/exit-codes.js';
import { ApiError, type ApiClient } from '../../src/api-client.js';

const ORG_ID = '3b241101-e2bb-4255-8caf-4136c566a962';
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'"><meta http-equiv="x-dns-prefetch-control" content="off">`;

interface PreviewCall {
	authorization: string;
	orgIdHeader: string | undefined;
	payload: Record<string, unknown>;
}

function previewClient(
	calls: PreviewCall[] = [],
	answer: () => { html: string; pageCount: number } = () => ({
		html: '<html>preview</html>',
		pageCount: 2,
	})
): ApiClient {
	return createFakeApiClient({
		previewTemplate: async (authorization, orgIdHeader, payload) => {
			calls.push({ authorization, orgIdHeader, payload });
			return answer();
		},
	});
}

/** A client that fails the test on any call: the command must refuse first. */
const noCallClient = (): ApiClient => createFakeApiClient({});

async function expectUsageError(promise: Promise<unknown>, message: RegExp): Promise<void> {
	const error = await promise.then(
		() => {
			throw new Error('expected the preview to be refused');
		},
		(err: unknown) => err
	);
	expect((error as Error).message).toMatch(message);
	expect(errorToExitCode(error)).toBe(2);
}

describe('poli preview', () => {
	let tempDir: string;
	let projectDir: string;
	let fakeHome: string;
	let savedEnvKey: string | undefined;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), 'poli-preview-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-preview-home-'));
		projectDir = await executeInit('test-project', { cwd: tempDir });
		await setupTemplate(projectDir, 'invoice');
		const manifest = await readManifest(projectDir);
		manifest.cloud = {
			orgSlug: 'acme',
			orgId: ORG_ID,
			projectSlug: 'test-project',
			projectId: '8274f64d-4ea2-4f96-b596-5727a7b17268',
		};
		await writeManifest(projectDir, manifest);
		await seedSession(
			{
				session: 'mock-session-token',
				user: { id: 'user_1', name: 'Test', email: 'test@test.com' },
			},
			fakeHome
		);
		savedEnvKey = process.env.POLI_PAGE_API_KEY;
		delete process.env.POLI_PAGE_API_KEY;
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
		if (savedEnvKey === undefined) delete process.env.POLI_PAGE_API_KEY;
		else process.env.POLI_PAGE_API_KEY = savedEnvKey;
	});

	describe('with a session', () => {
		it('previews the environment with the session, X-Poli-Org-Id and the render body', async () => {
			const calls: PreviewCall[] = [];
			await executePreview('invoice', {
				cwd: projectDir,
				target: 'staging',
				apiClient: previewClient(calls),
				homeDir: fakeHome,
				noOpen: true,
			});

			expect(calls).toHaveLength(1);
			expect(calls[0].authorization).toBe('Bearer mock-session-token');
			expect(calls[0].orgIdHeader).toBe(ORG_ID);
			expect(calls[0].payload).toEqual({
				project: 'test-project',
				template: 'invoice',
				environment: 'staging',
				data: { title: 'Sample', content: 'Hello' },
				format: 'A4',
				orientation: 'portrait',
				locale: 'en',
			});
		});

		it('writes the HTML, CSP added, to output/<name>/<format-orientation>/<name>.preview.html', async () => {
			const result = await executePreview('invoice', {
				cwd: projectDir,
				target: 'staging',
				apiClient: previewClient(),
				homeDir: fakeHome,
				noOpen: true,
			});

			const expected = join(
				projectDir,
				'output',
				'invoice',
				'a4-portrait',
				'invoice.preview.html'
			);
			expect(result).toEqual({
				template: 'invoice',
				environment: 'staging',
				html: '<html>preview</html>',
				pageCount: 2,
				outputPath: expected,
			});
			expect(await readFile(expected, 'utf-8')).toBe(
				`<html><head>${CSP_META}</head>preview</html>`
			);
		});

		it('honours -o', async () => {
			const custom = join(tempDir, 'nested', 'p.html');
			const result = await executePreview('invoice', {
				cwd: projectDir,
				target: 'staging',
				output: custom,
				apiClient: previewClient(),
				homeDir: fakeHome,
				noOpen: true,
			});
			expect(result.outputPath).toBe(custom);
			expect(await readFile(custom, 'utf-8')).toContain(CSP_META);
		});

		it('sends --data in place of the mock, locale included', async () => {
			const dataPath = join(tempDir, 'data.json');
			await writeFile(
				dataPath,
				JSON.stringify({ locale: 'fr-FR', data: { title: 'Bonjour' } })
			);
			const calls: PreviewCall[] = [];
			await executePreview('invoice', {
				cwd: projectDir,
				target: 'staging',
				data: dataPath,
				apiClient: previewClient(calls),
				homeDir: fakeHome,
				noOpen: true,
			});
			expect(calls[0].payload.data).toEqual({ title: 'Bonjour' });
			expect(calls[0].payload.locale).toBe('fr-FR');
		});

		it('opens the written file, unless noOpen', async () => {
			const opened: string[] = [];
			const result = await executePreview('invoice', {
				cwd: projectDir,
				target: 'staging',
				apiClient: previewClient(),
				homeDir: fakeHome,
				openFn: async (path) => {
					opened.push(path);
				},
			});
			expect(opened).toEqual([result.outputPath]);

			opened.length = 0;
			await executePreview('invoice', {
				cwd: projectDir,
				target: 'staging',
				apiClient: previewClient(),
				homeDir: fakeHome,
				noOpen: true,
				openFn: async (path) => {
					opened.push(path);
				},
			});
			expect(opened).toEqual([]);
		});

		it('writes and opens nothing in JSON mode', async () => {
			const opened: string[] = [];
			const result = await executePreview('invoice', {
				cwd: projectDir,
				target: 'staging',
				apiClient: previewClient(),
				homeDir: fakeHome,
				json: true,
				openFn: async (path) => {
					opened.push(path);
				},
			});
			expect(result.outputPath).toBeUndefined();
			expect(result.html).toBe('<html>preview</html>');
			expect(opened).toEqual([]);
			await expect(stat(join(projectDir, 'output'))).rejects.toMatchObject({
				code: 'ENOENT',
			});
		});

		it('refuses a symlink planted at the default path before the call, leaving its target untouched', async () => {
			const victim = join(tempDir, 'victim');
			await writeFile(victim, 'original');
			const dir = join(projectDir, 'output', 'invoice', 'a4-portrait');
			await mkdir(dir, { recursive: true });
			await symlink(victim, join(dir, 'invoice.preview.html'));

			await expect(
				executePreview('invoice', {
					cwd: projectDir,
					target: 'staging',
					apiClient: noCallClient(),
					homeDir: fakeHome,
					noOpen: true,
				})
			).rejects.toThrow(/Refusing path/);
			expect(await readFile(victim, 'utf-8')).toBe('original');
		});
	});

	describe('refusals before any call', () => {
		it.each([undefined, 'draft'])(
			'refuses the draft (target %s): the preview reads a published environment',
			async (target) => {
				await expectUsageError(
					executePreview('invoice', {
						cwd: projectDir,
						target,
						apiClient: noCallClient(),
						homeDir: fakeHome,
					}),
					/published in an environment.*`invoice@<environment>`.*`poli render invoice`/
				);
			}
		);

		it('refuses the draft before reading the project, even in an unlinked folder', async () => {
			await expectUsageError(
				executePreview('invoice', {
					cwd: tempDir,
					apiClient: noCallClient(),
					homeDir: fakeHome,
				}),
				/`poli render invoice`/
			);
		});

		it.each(['1.2.3', 'latest', 'Bad_Env'])('refuses the target `%s`', async (target) => {
			await expectUsageError(
				executePreview('invoice', {
					cwd: projectDir,
					target,
					apiClient: noCallClient(),
					homeDir: fakeHome,
				}),
				/invoice@<environment>/
			);
		});

		it('refuses an unknown local template', async () => {
			await expect(
				executePreview('nope', {
					cwd: projectDir,
					target: 'staging',
					apiClient: noCallClient(),
					homeDir: fakeHome,
				})
			).rejects.toThrow(/nope/);
		});

		it('refuses an unlinked folder', async () => {
			const manifest = await readManifest(projectDir);
			delete manifest.cloud;
			await writeManifest(projectDir, manifest);
			await expect(
				executePreview('invoice', {
					cwd: projectDir,
					target: 'staging',
					apiClient: noCallClient(),
					homeDir: fakeHome,
				})
			).rejects.toThrow(/poli link/);
		});
	});

	describe('with an API key', () => {
		it("previews the key's own environment with the key and no org header", async () => {
			process.env.POLI_PAGE_API_KEY = testApiKey('live');
			const calls: PreviewCall[] = [];
			await executePreview('invoice', {
				cwd: projectDir,
				target: 'live',
				apiClient: previewClient(calls),
				homeDir: fakeHome,
				noOpen: true,
			});
			expect(calls[0].authorization).toBe(`Bearer ${testApiKey('live')}`);
			expect(calls[0].orgIdHeader).toBeUndefined();
			expect(calls[0].payload.environment).toBe('live');
		});

		it('refuses another environment, naming the key one', async () => {
			process.env.POLI_PAGE_API_KEY = testApiKey('live');
			await expectUsageError(
				executePreview('invoice', {
					cwd: projectDir,
					target: 'sandbox',
					apiClient: noCallClient(),
					homeDir: fakeHome,
				}),
				/`live` environment, not `sandbox`.*`invoice@live`/
			);
		});
	});

	describe('API errors', () => {
		function failing(error: Error, calls: PreviewCall[] = []): ApiClient {
			return previewClient(calls, () => {
				throw error;
			});
		}

		it('PROJECT_NOT_IN_ENVIRONMENT suggests poli publish', async () => {
			await expectUsageError(
				executePreview('invoice', {
					cwd: projectDir,
					target: 'staging',
					apiClient: failing(
						new ApiError(
							'PROJECT_NOT_IN_ENVIRONMENT',
							404,
							'404 PROJECT_NOT_IN_ENVIRONMENT'
						)
					),
					homeDir: fakeHome,
				}),
				/`test-project` is not published in `staging`.*`poli publish --env staging`/
			);
		});

		it('TEMPLATE_NOT_FOUND names the template and suggests poli publish', async () => {
			await expectUsageError(
				executePreview('invoice', {
					cwd: projectDir,
					target: 'staging',
					apiClient: failing(
						new ApiError('TEMPLATE_NOT_FOUND', 404, '404 TEMPLATE_NOT_FOUND')
					),
					homeDir: fakeHome,
				}),
				/Template `invoice` is not in the copy of `test-project` published in `staging`/
			);
		});

		it('PUBLISH_IN_PROGRESS waits Retry-After and retries once', async () => {
			const calls: PreviewCall[] = [];
			const sleeps: number[] = [];
			const result = await executePreview('invoice', {
				cwd: projectDir,
				target: 'staging',
				apiClient: previewClient(calls, () => {
					if (calls.length === 1) {
						throw new ApiError(
							'PUBLISH_IN_PROGRESS',
							503,
							'503 PUBLISH_IN_PROGRESS',
							3
						);
					}
					return { html: '<html>ok</html>', pageCount: 1 };
				}),
				homeDir: fakeHome,
				noOpen: true,
				sleep: async (ms) => {
					sleeps.push(ms);
				},
			});
			expect(sleeps).toEqual([3000]);
			expect(calls).toHaveLength(2);
			expect(result.pageCount).toBe(1);
		});
	});
});
