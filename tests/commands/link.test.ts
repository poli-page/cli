import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeInit } from '../../src/commands/init.js';
import { executeLink, executeUnlink, parseAccessFlags } from '../../src/commands/link.js';
import { seedSession } from '../helpers/session.js';
import { isLinkConfirmed, recordLink } from '../../src/cloud-link.js';
import { readBases, writeBases } from '../../src/draft-bases.js';
import { MANIFEST_FILENAME } from '../../src/constants.js';
import { errorToExitCode } from '../../src/exit-codes.js';
import { ApiError, type ApiClient } from '../../src/api-client.js';
import { createFakeApiClient } from '../helpers/fake-api-client.js';
import { plantFilesOverLimit } from '../helpers/over-limit-project.js';
import { createFakeDraft } from '../helpers/fake-draft.js';

function createMockApiClient(overrides: Partial<ApiClient> = {}): ApiClient {
	return createFakeApiClient({
		getOrganizations: async () => [
			{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme Corp', slug: 'acme-corp' },
			{ id: 'a2c4e6f8-1b3d-4f5a-8c7e-9d0b2a4c6e81', name: 'Beta Inc', slug: 'beta-inc' },
		],
		listProjects: async () => [],
		createProject: async () => ({ id: '6fa459ea-ee8a-4ca4-894e-db77e160355e' }),
		// The first sync of a created project.
		...createFakeDraft().api,
		...overrides,
	});
}

describe('poli link / unlink', () => {
	let tempDir: string;
	let projectDir: string;
	let fakeHome: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), 'poli-link-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-home-'));
		projectDir = await executeInit('test-project', { cwd: tempDir });

		// Simulate logged-in user
		await seedSession(
			{
				session: 'mock-session',
				user: { id: 'user_1', name: 'Xavier', email: 'xavier@test.com' },
			},
			fakeHome
		);
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
	});

	describe('executeLink', () => {
		it('refuses a project over the file limits before any request', async () => {
			await plantFilesOverLimit(projectDir);

			const err = await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createFakeApiClient({}),
				homeDir: fakeHome,
			}).catch((e) => e);

			expect(err.message).toMatch(/more than 1000 files/);
			expect(errorToExitCode(err)).toBe(2);
			const manifest = JSON.parse(await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8'));
			expect(manifest.cloud).toBeUndefined();
		});

		it('writes the full cloud section to poli-page.json', async () => {
			await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createMockApiClient(),
				homeDir: fakeHome,
			});

			const manifest = JSON.parse(
				await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8')
			);

			expect(manifest.cloud).toEqual({
				orgSlug: 'acme-corp',
				orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
				projectSlug: 'test-project',
				projectId: '6fa459ea-ee8a-4ca4-894e-db77e160355e',
			});
		});

		it('records the link as confirmed, so dev syncs with no prompt', async () => {
			await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createMockApiClient(),
				homeDir: fakeHome,
			});

			expect(
				await isLinkConfirmed(projectDir, '6fa459ea-ee8a-4ca4-894e-db77e160355e', fakeHome)
			).toBe(true);
			const linksPath = join(fakeHome, '.polipage', 'links.json');
			expect((await stat(linksPath)).mode & 0o777).toBe(0o600);
		});

		it('does not cache an API key in credentials (CLI uses session auth)', async () => {
			const { readCredentials } = await import('../../src/credentials.js');
			const before = await readCredentials(fakeHome);
			await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createMockApiClient(),
				homeDir: fakeHome,
			});

			// The credentials file is as login left it: no key was minted or stored.
			expect(await readCredentials(fakeHome)).toEqual(before);
		});

		it('sends the full project payload (manifest + templates) to createProject', async () => {
			let receivedPayload: Record<string, unknown> | undefined;
			const client = createMockApiClient({
				createProject: async (_session, _orgId, payload) => {
					receivedPayload = payload as Record<string, unknown>;
					return { id: '6fa459ea-ee8a-4ca4-894e-db77e160355e' };
				},
			});

			await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: client,
				homeDir: fakeHome,
			});

			expect(receivedPayload).toBeDefined();
			expect(receivedPayload).toHaveProperty('manifest');
			expect(receivedPayload).toHaveProperty('templates');
			// `name` and `slug` (the previous shape) must not be at the top level —
			// they belong inside `manifest.project`.
			expect(receivedPayload).not.toHaveProperty('name');
			expect(receivedPayload).not.toHaveProperty('slug');

			const manifest = (receivedPayload as { manifest: { project: { name: string } } })
				.manifest;
			expect(manifest.project.name).toBe('test-project');
		});

		describe('when the organization already has a project with the same slug', () => {
			let createCalled: boolean;
			let client: ApiClient;

			beforeEach(() => {
				createCalled = false;
				client = createMockApiClient({
					listProjects: async () => [
						{ id: 'existing_proj_id', name: 'Test Project', slug: 'test-project' },
					],
					createProject: async () => {
						createCalled = true;
						return { id: 'NEW_id_should_not_be_used' };
					},
				});
			});

			async function readCloud() {
				const manifest = JSON.parse(
					await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8')
				);
				return manifest.cloud;
			}

			it('links to it with existing: true (re-link)', async () => {
				await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: client,
					homeDir: fakeHome,
					existing: true,
				});

				expect(createCalled).toBe(false);
				expect((await readCloud()).projectId).toBe('existing_proj_id');
				expect(await isLinkConfirmed(projectDir, 'existing_proj_id', fakeHome)).toBe(true);
			});

			it('refuses with exit 2 and writes nothing when nobody can be asked', async () => {
				const error = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: client,
					homeDir: fakeHome,
				}).catch((e: unknown) => e);

				expect(error).toBeInstanceOf(Error);
				expect((error as Error).message).toMatch(/--existing/);
				expect(errorToExitCode(error)).toBe(2);
				expect(createCalled).toBe(false);
				expect(await readCloud()).toBeUndefined();
				expect(await isLinkConfirmed(projectDir, 'existing_proj_id', fakeHome)).toBe(false);
			});

			it('names a server project and organization with control characters on one line', async () => {
				const error = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme\u0007corp',
					apiClient: createMockApiClient({
						getOrganizations: async () => [
							{
								id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
								name: 'Acme',
								slug: 'acme\u0007corp',
							},
						],
						listProjects: async () => [
							{
								id: 'existing_proj_id',
								name: 'Test\nProject\u001b[2J',
								slug: 'test-project',
							},
						],
					}),
					homeDir: fakeHome,
				}).catch((e: unknown) => e);

				expect((error as Error).message).toMatch(
					/^Organization "acme corp" already has a project "Test Project \[2J" \(test-project\)\. [^\p{Cc}]+$/u
				);
			});

			it('asks, naming the project and organization, and links on yes', async () => {
				const confirmExisting = vi.fn(async () => true);
				await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: client,
					homeDir: fakeHome,
					confirmExisting,
				});

				expect(confirmExisting).toHaveBeenCalledWith({
					org: {
						id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
						name: 'Acme Corp',
						slug: 'acme-corp',
					},
					project: { id: 'existing_proj_id', name: 'Test Project', slug: 'test-project' },
				});
				expect(createCalled).toBe(false);
				expect((await readCloud()).projectId).toBe('existing_proj_id');
			});

			it('leaves the folder unlinked on no', async () => {
				const error = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: client,
					homeDir: fakeHome,
					confirmExisting: async () => false,
				}).catch((e: unknown) => e);

				expect((error as Error).message).toMatch(/Link cancelled/);
				expect(errorToExitCode(error)).toBe(1);
				expect(createCalled).toBe(false);
				expect(await readCloud()).toBeUndefined();
				expect(await isLinkConfirmed(projectDir, 'existing_proj_id', fakeHome)).toBe(false);
			});

			it('does not ask with existing: true', async () => {
				const confirmExisting = vi.fn(async () => false);
				await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: client,
					homeDir: fakeHome,
					existing: true,
					confirmExisting,
				});

				expect(confirmExisting).not.toHaveBeenCalled();
				expect((await readCloud()).projectId).toBe('existing_proj_id');
			});
		});

		it('does not ask when the project is new', async () => {
			const confirmExisting = vi.fn(async () => false);
			await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createMockApiClient(),
				homeDir: fakeHome,
				confirmExisting,
			});

			expect(confirmExisting).not.toHaveBeenCalled();
		});

		it('should throw if not logged in', async () => {
			const emptyHome = await mkdtemp(join(tmpdir(), 'poli-nologin-'));
			await expect(
				executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: createMockApiClient(),
					homeDir: emptyHome,
				})
			).rejects.toThrow(/Not logged in/);
			await rm(emptyHome, { recursive: true, force: true });
		});

		it('should throw if no poli-page.json', async () => {
			await expect(
				executeLink({
					cwd: tempDir + '/nonexistent',
					orgSlug: 'acme-corp',
					apiClient: createMockApiClient(),
					homeDir: fakeHome,
				})
			).rejects.toThrow(/poli-page\.json/);
		});

		it('should throw if project is already linked', async () => {
			await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createMockApiClient(),
				homeDir: fakeHome,
			});

			await expect(
				executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: createMockApiClient(),
					homeDir: fakeHome,
				})
			).rejects.toThrow(/already linked/);
		});

		it('reports the project as created', async () => {
			const result = await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createMockApiClient(),
				homeDir: fakeHome,
			});

			expect(result).toEqual({
				projectId: '6fa459ea-ee8a-4ca4-894e-db77e160355e',
				created: true,
			});
		});

		describe('project access (--access, --team)', () => {
			const DESIGN = {
				id: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
				name: 'Design',
				slug: 'design',
				isMember: true,
			};
			const OPS = {
				id: '9c858901-8a57-4791-81fe-4c455b099bc9',
				name: 'Ops',
				slug: 'ops',
				isMember: false,
			};
			let payloads: Array<Record<string, unknown>>;
			let teamCalls: number;

			function accessClient(overrides: Partial<ApiClient> = {}): ApiClient {
				return createMockApiClient({
					listTeams: async () => {
						teamCalls += 1;
						return [DESIGN, OPS];
					},
					createProject: async (_session, _orgId, payload) => {
						payloads.push(payload);
						return {
							id: '6fa459ea-ee8a-4ca4-894e-db77e160355e',
							...(payload.access ? { access: payload.access as 'open' | 'restricted' } : {}),
						};
					},
					...overrides,
				});
			}

			async function readCloud() {
				const manifest = JSON.parse(
					await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8')
				);
				return manifest.cloud;
			}

			beforeEach(() => {
				payloads = [];
				teamCalls = 0;
			});

			it('sends no access field and lists no teams without flags', async () => {
				const result = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: accessClient(),
					homeDir: fakeHome,
				});

				expect(payloads).toHaveLength(1);
				expect(payloads[0]).not.toHaveProperty('access');
				expect(payloads[0]).not.toHaveProperty('teamId');
				expect(teamCalls).toBe(0);
				expect(result.access).toBeUndefined();
			});

			it('creates with access restricted and the team id for --team', async () => {
				const result = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: accessClient(),
					homeDir: fakeHome,
					...parseAccessFlags({ team: 'design' }),
				});

				expect(payloads[0]).toMatchObject({ access: 'restricted', teamId: DESIGN.id });
				expect(teamCalls).toBe(1);
				expect(result).toEqual({
					projectId: '6fa459ea-ee8a-4ca4-894e-db77e160355e',
					created: true,
					access: 'restricted',
				});
			});

			it('creates restricted to the user for --access restricted', async () => {
				await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: accessClient(),
					homeDir: fakeHome,
					...parseAccessFlags({ access: 'restricted' }),
				});

				expect(payloads[0]).toMatchObject({ access: 'restricted' });
				expect(payloads[0]).not.toHaveProperty('teamId');
				expect(teamCalls).toBe(0);
			});

			it('creates open for --access open', async () => {
				const result = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: accessClient(),
					homeDir: fakeHome,
					...parseAccessFlags({ access: 'open' }),
				});

				expect(payloads[0]).toMatchObject({ access: 'open' });
				expect(payloads[0]).not.toHaveProperty('teamId');
				expect(result.access).toBe('open');
			});

			it('refuses an unknown --access value', () => {
				let err: unknown;
				try {
					parseAccessFlags({ access: 'private' });
				} catch (e) {
					err = e;
				}
				expect((err as Error).message).toBe('`--access` must be `open` or `restricted`.');
				expect(errorToExitCode(err)).toBe(2);
			});

			it('refuses --team with --access open', () => {
				let err: unknown;
				try {
					parseAccessFlags({ access: 'open', team: 'design' });
				} catch (e) {
					err = e;
				}
				expect((err as Error).message).toBe(
					'`--team` needs `--access restricted`, or no `--access`.'
				);
				expect(errorToExitCode(err)).toBe(2);
			});

			it('--team implies --access restricted', () => {
				expect(parseAccessFlags({ team: 'design' })).toEqual({
					access: 'restricted',
					teamSlug: 'design',
				});
				expect(parseAccessFlags({ access: 'restricted', team: 'design' })).toEqual({
					access: 'restricted',
					teamSlug: 'design',
				});
				expect(parseAccessFlags({})).toEqual({});
			});

			it('refuses an unknown team', async () => {
				const err = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: accessClient(),
					homeDir: fakeHome,
					...parseAccessFlags({ team: 'sales' }),
				}).catch((e: unknown) => e);

				expect((err as Error).message).toBe(
					'Team "sales" not found in "acme-corp". Your teams: design.'
				);
				expect(errorToExitCode(err)).toBe(2);
				expect(payloads).toEqual([]);
				expect(await readCloud()).toBeUndefined();
			});

			it('refuses a team the user is not in', async () => {
				const err = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: accessClient({
						listTeams: async () => [OPS],
					}),
					homeDir: fakeHome,
					...parseAccessFlags({ team: 'ops' }),
				}).catch((e: unknown) => e);

				expect((err as Error).message).toBe(
					'You are not a member of team "ops": a project can be restricted only to a team you belong to. Your teams: none.'
				);
				expect(errorToExitCode(err)).toBe(2);
				expect(payloads).toEqual([]);
				expect(await readCloud()).toBeUndefined();
			});

			it('refuses --access on an existing project', async () => {
				const before = await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8');
				const err = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					existing: true,
					apiClient: accessClient({
						listProjects: async () => [
							{ id: 'existing_proj_id', name: 'Test Project', slug: 'test-project' },
						],
					}),
					homeDir: fakeHome,
					...parseAccessFlags({ access: 'restricted' }),
				}).catch((e: unknown) => e);

				expect((err as Error).message).toBe(
					'Organization "acme-corp" already has a project "test-project": `--access` and `--team` apply only when `poli link` creates the project. Link without them, then change its access in the dashboard (project Access tab).'
				);
				expect(errorToExitCode(err)).toBe(2);
				expect(teamCalls).toBe(0);
				expect(payloads).toEqual([]);
				expect(await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8')).toBe(before);
				expect(await isLinkConfirmed(projectDir, 'existing_proj_id', fakeHome)).toBe(false);
			});

			it('refuses an existing project where the user is viewer (exit 5)', async () => {
				const before = await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8');
				const confirmExisting = vi.fn(async () => true);
				const err = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: accessClient({
						listProjects: async () => [
							{
								id: 'existing_proj_id',
								name: 'Test Project',
								slug: 'test-project',
								access: 'restricted',
								role: 'viewer',
							},
						],
					}),
					homeDir: fakeHome,
					confirmExisting,
					// The viewer refusal comes first: it is the one that matters.
					...parseAccessFlags({ access: 'restricted' }),
				}).catch((e: unknown) => e);

				expect((err as Error).message).toBe(
					'You are a viewer on "acme-corp/test-project": linking syncs this folder to its draft, which needs the developer role. Ask a maintainer of the project, or an owner or admin of the organization, for it.'
				);
				expect(errorToExitCode(err)).toBe(5);
				expect(confirmExisting).not.toHaveBeenCalled();
				expect(await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8')).toBe(before);
			});

			it('explains a slug taken by a project the user cannot see', async () => {
				const err = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: accessClient({
						createProject: async () => {
							throw new ApiError('SLUG_ALREADY_EXISTS', 409, '409 SLUG_ALREADY_EXISTS');
						},
					}),
					homeDir: fakeHome,
				}).catch((e: unknown) => e);

				expect(err).toBeInstanceOf(ApiError);
				expect((err as ApiError).code).toBe('SLUG_ALREADY_EXISTS');
				expect((err as Error).message).toBe(
					'Organization "acme-corp" already has a project "test-project" that you cannot see: it is restricted. Ask an owner or admin of the organization for access, or rename the project (`project.name` in poli-page.json) and run `poli link` again.'
				);
				expect(errorToExitCode(err)).toBe(3);
				expect(await readCloud()).toBeUndefined();
			});

			it('returns created access for the success line', async () => {
				const result = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: accessClient({
						// The organization restricts new projects: no flag, yet restricted.
						createProject: async () => ({
							id: '6fa459ea-ee8a-4ca4-894e-db77e160355e',
							access: 'restricted',
						}),
					}),
					homeDir: fakeHome,
				});

				expect(result.access).toBe('restricted');
			});

			it('reports no access for an existing project', async () => {
				const result = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					existing: true,
					apiClient: accessClient({
						listProjects: async () => [
							{
								id: 'existing_proj_id',
								name: 'Test Project',
								slug: 'test-project',
								access: 'restricted',
								role: 'developer',
							},
						],
					}),
					homeDir: fakeHome,
				});

				expect(result).toEqual({ projectId: 'existing_proj_id', created: false });
			});
		});

		describe('safe links: the next sync reconciles', () => {
			const EXISTING_ID = '3d3c1a52-6c0e-4a8e-9a57-2f5c0e0a7b11';
			const HASH = 'a'.repeat(64);

			/** A stale entry, as an earlier link of this folder would have left. */
			async function staleBases(projectId: string): Promise<void> {
				await writeBases(
					projectDir,
					projectId,
					{ 'tailwind.css': { server: HASH, local: HASH } },
					fakeHome
				);
			}

			async function readCloud() {
				return JSON.parse(await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8'))
					.cloud;
			}

			it('link --existing forgets bases and uploads nothing', async () => {
				await staleBases(EXISTING_ID);
				const calls: string[] = [];
				const client = createFakeApiClient({
					getOrganizations: async () => [
						{ id: '0e89d99e-1516-4b48-baa1-f49e660ad1c1', name: 'Acme', slug: 'acme-corp' },
					],
					listProjects: async () => {
						calls.push('listProjects');
						return [{ id: EXISTING_ID, name: 'Test Project', slug: 'test-project' }];
					},
				});

				await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: client,
					homeDir: fakeHome,
					existing: true,
				});

				// The fake client rejects any call it does not stub: no create, no sync.
				expect(calls).toEqual(['listProjects']);
				expect((await readCloud()).projectId).toBe(EXISTING_ID);
				expect(await readBases(projectDir, EXISTING_ID, fakeHome)).toBeNull();
			});

			it('link of a new project forgets bases, then its first sync records the draft\'s', async () => {
				await staleBases('6fa459ea-ee8a-4ca4-894e-db77e160355e');
				const draft = createFakeDraft();

				await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: createMockApiClient(draft.api),
					homeDir: fakeHome,
				});

				// The stale base is gone: the sync sent the file as new, with base `null`.
				expect(draft.bodies[0]!.added.find((e) => e.path === 'tailwind.css')?.baseSha256).toBeNull();
				const bases = await readBases(projectDir, '6fa459ea-ee8a-4ca4-894e-db77e160355e', fakeHome);
				expect(bases!['tailwind.css']!.server).not.toBe(HASH);
				expect(Object.keys(bases!).sort()).toEqual([...draft.files.keys()].sort());
			});

			it('creates the project with the manifest, templates and tailwind.css, and syncs the rest', async () => {
				await mkdir(join(projectDir, 'assets', 'images'), { recursive: true });
				await writeFile(join(projectDir, 'assets', 'images', 'logo.png'), Buffer.from([0x89, 0x50]));
				const draft = createFakeDraft();
				const payloads: Array<Record<string, unknown>> = [];

				const result = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: createMockApiClient({
						...draft.api,
						createProject: async (_session, _orgId, payload) => {
							payloads.push(payload);
							return { id: '6fa459ea-ee8a-4ca4-894e-db77e160355e' };
						},
					}),
					homeDir: fakeHome,
				});

				expect(result.syncError).toBeUndefined();
				expect(payloads[0]).not.toHaveProperty('images');
				expect(draft.files.get('assets/images/logo.png')).toEqual(Buffer.from([0x89, 0x50]));
			});

			it('keeps the link when the first sync fails, and reports it', async () => {
				const result = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: createMockApiClient({
						listDraftFiles: async () => {
							throw new ApiError('INTERNAL_ERROR', 500, 'boom');
						},
					}),
					homeDir: fakeHome,
				});

				expect(result.created).toBe(true);
				expect(result.syncError).toMatchObject({ code: 'INTERNAL_ERROR' });
				expect((await readCloud()).projectId).toBe('6fa459ea-ee8a-4ca4-894e-db77e160355e');
			});

			it('link --project links that slug', async () => {
				await staleBases(EXISTING_ID);
				const confirmExisting = vi.fn(async () => false);
				let createCalled = false;

				await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					project: 'custom-slug',
					apiClient: createMockApiClient({
						listProjects: async () => [
							{ id: '9b2f6d0e-0c1a-4f3e-8d5b-7a6c4e2f1b90', name: 'Other', slug: 'other' },
							{ id: EXISTING_ID, name: 'Chosen name', slug: 'custom-slug' },
						],
						createProject: async () => {
							createCalled = true;
							return { id: 'NEW_id_should_not_be_used' };
						},
					}),
					homeDir: fakeHome,
					confirmExisting,
				});

				expect(createCalled).toBe(false);
				// The user named the project: nothing to confirm.
				expect(confirmExisting).not.toHaveBeenCalled();
				expect(await readCloud()).toEqual({
					orgSlug: 'acme-corp',
					orgId: '0e89d99e-1516-4b48-baa1-f49e660ad1c1',
					projectSlug: 'custom-slug',
					projectId: EXISTING_ID,
				});
				expect(await isLinkConfirmed(projectDir, EXISTING_ID, fakeHome)).toBe(true);
				expect(await readBases(projectDir, EXISTING_ID, fakeHome)).toBeNull();
			});

			it('link --project exits 2 for a project it cannot see, and links nothing', async () => {
				const err = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					project: 'nope',
					apiClient: createMockApiClient(),
					homeDir: fakeHome,
				}).catch((e: unknown) => e);

				expect((err as Error).message).toMatch(/"acme-corp\/nope" not found or not visible/);
				expect(errorToExitCode(err)).toBe(2);
				expect(await readCloud()).toBeUndefined();
			});

			it('link --project exits 5 for a project the user can only view', async () => {
				const err = await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					project: 'custom-slug',
					apiClient: createMockApiClient({
						listProjects: async () => [
							{ id: EXISTING_ID, name: 'Chosen', slug: 'custom-slug', role: 'viewer' },
						],
					}),
					homeDir: fakeHome,
				}).catch((e: unknown) => e);

				expect((err as Error).message).toMatch(/^You are a viewer on "acme-corp\/custom-slug"/);
				expect(errorToExitCode(err)).toBe(5);
				expect(await readCloud()).toBeUndefined();
				expect(await isLinkConfirmed(projectDir, EXISTING_ID, fakeHome)).toBe(false);
			});

			it('link derives Société as societe', async () => {
				const manifestPath = join(projectDir, MANIFEST_FILENAME);
				const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'));
				manifest.project.name = 'Société Générale';
				await writeFile(manifestPath, JSON.stringify(manifest));

				await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					existing: true,
					apiClient: createMockApiClient({
						listProjects: async () => [
							{ id: EXISTING_ID, name: 'Société Générale', slug: 'societe-generale' },
						],
					}),
					homeDir: fakeHome,
				});

				const cloud = await readCloud();
				expect(cloud.projectSlug).toBe('societe-generale');
				expect(cloud.projectId).toBe(EXISTING_ID);
			});
		});
	});

	describe('executeUnlink', () => {
		it('forgets the bases of the folder', async () => {
			await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createMockApiClient(),
				homeDir: fakeHome,
			});
			const HASH = 'b'.repeat(64);
			await writeBases(
				projectDir,
				'6fa459ea-ee8a-4ca4-894e-db77e160355e',
				{ 'tailwind.css': { server: HASH, local: HASH } },
				fakeHome
			);

			await executeUnlink({ cwd: projectDir, homeDir: fakeHome });

			expect(
				await readBases(projectDir, '6fa459ea-ee8a-4ca4-894e-db77e160355e', fakeHome)
			).toBeNull();
		});

		it('should remove cloud config from poli-page.json', async () => {
			await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createMockApiClient(),
				homeDir: fakeHome,
			});

			await executeUnlink({ cwd: projectDir });

			const manifest = JSON.parse(
				await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8')
			);
			expect(manifest.cloud).toBeUndefined();
		});

		it('silently drops project.version and cloud.track from an old manifest', async () => {
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({
					project: { name: 'test-project', version: '1.2.0' },
					cloud: {
						orgSlug: 'acme-corp',
						projectId: '6fa459ea-ee8a-4ca4-894e-db77e160355e',
						track: '1.2',
					},
				})
			);
			const log = vi.spyOn(console, 'log').mockImplementation(() => {});
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				await executeUnlink({ cwd: projectDir });
				expect(log).not.toHaveBeenCalled();
				expect(warn).not.toHaveBeenCalled();
				expect(error).not.toHaveBeenCalled();
			} finally {
				log.mockRestore();
				warn.mockRestore();
				error.mockRestore();
			}

			const manifest = JSON.parse(
				await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8')
			);
			expect(manifest).toEqual({ project: { name: 'test-project' } });
		});

		it('removes a cloud block whose ids are not UUIDs', async () => {
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({
					project: { name: 'test-project' },
					cloud: { orgSlug: 'acme-corp', orgId: 'org_1', projectId: 'proj_1' },
				})
			);

			await executeUnlink({ cwd: projectDir, homeDir: fakeHome });

			const manifest = JSON.parse(
				await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8')
			);
			expect(manifest).toEqual({ project: { name: 'test-project' } });
		});

		it('still validates the rest of the manifest', async () => {
			await writeFile(
				join(projectDir, MANIFEST_FILENAME),
				JSON.stringify({
					project: {},
					cloud: { orgSlug: 'acme-corp', projectId: 'proj_1' },
				})
			);
			await expect(executeUnlink({ cwd: projectDir })).rejects.toThrow(/project\.name/);
		});

		it("forgets the folder's confirmed link, and only that folder's", async () => {
			const other = await mkdtemp(join(tmpdir(), 'poli-link-other-'));
			try {
				await executeLink({
					cwd: projectDir,
					orgSlug: 'acme-corp',
					apiClient: createMockApiClient(),
					homeDir: fakeHome,
				});
				await recordLink(other, 'proj_other', fakeHome);

				await executeUnlink({ cwd: projectDir, homeDir: fakeHome });

				expect(
					await isLinkConfirmed(
						projectDir,
						'6fa459ea-ee8a-4ca4-894e-db77e160355e',
						fakeHome
					)
				).toBe(false);
				expect(await isLinkConfirmed(other, 'proj_other', fakeHome)).toBe(true);
			} finally {
				await rm(other, { recursive: true, force: true });
			}
		});

		it('keeps the cloud block when the confirmed link cannot be forgotten, so unlink can be retried', async () => {
			await executeLink({
				cwd: projectDir,
				orgSlug: 'acme-corp',
				apiClient: createMockApiClient(),
				homeDir: fakeHome,
			});
			const linksPath = join(fakeHome, '.polipage', 'links.json');
			// A directory in place of links.json makes forgetLink fail.
			await rm(linksPath);
			await mkdir(linksPath);

			await expect(executeUnlink({ cwd: projectDir, homeDir: fakeHome })).rejects.toThrow();

			const manifest = JSON.parse(
				await readFile(join(projectDir, MANIFEST_FILENAME), 'utf-8')
			);
			expect(manifest.cloud).toBeDefined();
		});

		it('should throw if not linked', async () => {
			await expect(executeUnlink({ cwd: projectDir })).rejects.toThrow(/not linked/);
		});

		it('should throw if no poli-page.json', async () => {
			await expect(executeUnlink({ cwd: tempDir + '/nonexistent' })).rejects.toThrow(
				/poli-page\.json/
			);
		});
	});
});
