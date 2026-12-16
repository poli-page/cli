import { Command } from 'commander';
import { readProjectManifest, readProjectManifestJson, writeManifest } from '../manifest.js';
import { parseManifestWithoutCloud } from '../manifest.schema.js';
import { getSessionToken, readCredentials, storedSessionToken } from '../credentials.js';
import { ApiError, createApiClient, type ApiClient, type ProjectAccess } from '../api-client.js';
import { collectProjectPayload } from '../project-loader.js';
import { createProjectSyncer, listProjectFiles } from '../project-sync.js';
import { SYNC_MAX_NETWORK_ATTEMPTS } from './sync.js';
import {
	confirmExistingProjectPrompt,
	forgetLink,
	recordLink,
	UnconfirmedLinkError,
	type LinkTarget,
} from '../cloud-link.js';
import { forgetBases } from '../draft-bases.js';
import { errorToExitCode, ExitCode, UsageError } from '../exit-codes.js';
import { oneLine } from '../output.js';
import { toKebabCase } from '../slug.js';
import { startSpinner } from '../spinner.js';
import type { Ora } from 'ora';

export interface LinkOptions {
	cwd?: string;
	orgSlug: string;
	apiClient?: ApiClient;
	homeDir?: string;
	/** Link to a project of the same slug without asking (`--existing`). */
	existing?: boolean;
	/**
	 * Link to the existing project of this slug (`--project`), for a project
	 * whose slug is not the one its name gives. Never creates one.
	 */
	project?: string;
	/** Asks before linking to a project of the same slug; absent when nobody can answer. */
	confirmExisting?: (target: LinkTarget) => Promise<boolean>;
	/**
	 * The access of the project the link creates (`--access`, implied
	 * `restricted` by `--team`). Absent, no `access` is sent: the
	 * organization's setting applies, else open. Refused on an existing project.
	 */
	access?: ProjectAccess;
	/** The team to restrict the created project to (`--team`): one the user belongs to. */
	teamSlug?: string;
}

/**
 * A project where the user is a viewer: linking syncs the folder to its
 * draft, which a viewer can neither read nor write. Exits 5.
 */
export class ViewerOnlyProjectError extends Error {
	readonly exitCode = ExitCode.NOT_AUTHORIZED;

	constructor(orgSlug: string, projectSlug: string) {
		super(
			`You are a viewer on "${oneLine(orgSlug)}/${oneLine(projectSlug)}": linking syncs this folder to its draft, which needs the developer role. Ask a maintainer of the project, or an owner or admin of the organization, for it.`
		);
	}
}

/**
 * `--access` and `--team` as given on the command line, checked before any
 * request: `--team` implies `--access restricted`. Throws a `UsageError`.
 */
export function parseAccessFlags(opts: { access?: string; team?: string }): {
	access?: ProjectAccess;
	teamSlug?: string;
} {
	if (opts.access !== undefined && opts.access !== 'open' && opts.access !== 'restricted') {
		throw new UsageError('`--access` must be `open` or `restricted`.');
	}
	if (opts.team === undefined) {
		return opts.access === undefined ? {} : { access: opts.access };
	}
	if (opts.access === 'open') {
		throw new UsageError('`--team` needs `--access restricted`, or no `--access`.');
	}
	return { access: 'restricted', teamSlug: opts.team };
}

export interface LinkResult {
	projectId: string;
	/** The link created the project (none of that slug existed). */
	created: boolean;
	/** The created project's access, as the API answered it; absent for an existing project. */
	access?: ProjectAccess;
	/**
	 * A created project gets the folder's other files (images, fonts,
	 * partials, text files) by a first sync. Its failure leaves the link in
	 * place: `poli dev` or `poli sync` retries.
	 */
	syncError?: unknown;
}

export interface Organization {
	id: string;
	name: string;
	slug: string;
}

export function findOrganization(orgs: Organization[], slug: string): Organization {
	const org = orgs.find((o) => o.slug === slug);
	if (!org) {
		const available = orgs.map((o) => oneLine(o.slug)).join(', ') || 'none';
		throw new Error(`Organization "${oneLine(slug)}" not found. Available: ${available}`);
	}
	return org;
}

/** Interactive organization picker (TTY only); resolves to the chosen slug. */
export async function promptForOrganization(
	orgs: Organization[],
	message = 'Select an organization:'
): Promise<string> {
	const { select } = await import('@inquirer/prompts');
	return select({
		message,
		choices: orgs.map((org) => ({
			name: `${oneLine(org.name)} (${oneLine(org.slug)})`,
			value: org.slug,
		})),
	});
}

export async function executeLink(options: LinkOptions): Promise<LinkResult> {
	const cwd = options.cwd ?? process.cwd();
	const client = options.apiClient ?? createApiClient();
	const session = await getSessionToken(options.homeDir);

	const manifest = await readProjectManifest(cwd);

	if (manifest.cloud) {
		throw new Error(
			`Project is already linked to "${manifest.cloud.orgSlug}". Run "poli unlink" first.`
		);
	}

	// The file set the payload is built from, checked against the limits before the first request.
	await listProjectFiles(cwd);

	const orgs = await client.getOrganizations(session);
	const org = findOrganization(orgs, options.orgSlug);

	// The project `--project` names, or the slug the API gives a project of this name.
	const projectSlug = options.project ?? toKebabCase(manifest.project.name);
	const existingProjects = await client.listProjects(session, org.id);
	const existing = existingProjects.find((p) => p.slug === projectSlug);
	if (options.project !== undefined && !existing) {
		throw new UsageError(
			`Project "${oneLine(org.slug)}/${oneLine(options.project)}" not found or not visible to you.`
		);
	}
	if (existing?.role === 'viewer') {
		throw new ViewerOnlyProjectError(org.slug, existing.slug);
	}
	const accessRequested = options.access !== undefined || options.teamSlug !== undefined;
	if (existing && accessRequested) {
		// Linking would leave a project the user believes restricted as it is.
		throw new UsageError(
			`Organization "${oneLine(org.slug)}" already has a project "${oneLine(existing.slug)}": \`--access\` and \`--team\` apply only when \`poli link\` creates the project. Link without them, then change its access in the dashboard (project Access tab).`
		);
	}

	let result: LinkResult;
	if (existing) {
		// Another project of that slug is someone's draft: the user says it is
		// this folder's (`--existing`, `--project`, or asked) before it is linked.
		if (!options.existing && options.project === undefined) {
			const target = { org, project: existing };
			if (!options.confirmExisting) {
				throw new UnconfirmedLinkError(
					`Organization "${oneLine(org.slug)}" already has a project "${oneLine(existing.name)}" (${existing.slug}). Re-run with \`--existing\` to link this folder to it, or in a terminal to be asked.`
				);
			}
			if (!(await options.confirmExisting(target))) {
				throw new Error('Link cancelled: the folder was left unlinked.');
			}
		}
		result = { projectId: existing.id, created: false };
	} else {
		// Without a flag, no access field: the organization's setting applies.
		const access: Record<string, unknown> = {};
		if (options.access !== undefined) access.access = options.access;
		if (options.teamSlug !== undefined) {
			access.teamId = await resolveTeamId(client, session, org, options.teamSlug);
		}
		// The API expects the full project bundle (manifest + templates +
		// optional images + tailwind).
		// The server derives the slug from `manifest.project.name`.
		const payload = await collectProjectPayload(cwd, manifest);
		let created: Awaited<ReturnType<ApiClient['createProject']>>;
		try {
			created = await client.createProject(session, org.id, { ...payload, ...access });
		} catch (err) {
			// The list showed no project of this slug, so the one that has it is
			// restricted and hidden from the user: "already exists" would point
			// to a project they cannot find.
			if (err instanceof ApiError && err.code === 'SLUG_ALREADY_EXISTS') {
				throw new ApiError(
					err.code,
					err.httpStatus,
					`Organization "${oneLine(org.slug)}" already has a project "${oneLine(projectSlug)}" that you cannot see: it is restricted. Ask an owner or admin of the organization for access, or rename the project (\`project.name\` in poli-page.json) and run \`poli link\` again.`,
					err.retryAfter,
					err.body
				);
			}
			throw err;
		}
		result = {
			projectId: created.id,
			created: true,
			...(created.access === 'open' || created.access === 'restricted'
				? { access: created.access }
				: {}),
		};
	}
	const projectId = result.projectId;

	manifest.cloud = {
		orgSlug: options.orgSlug,
		orgId: org.id,
		projectSlug,
		projectId,
	};

	// Bases an earlier link of this folder left are not this link's: without
	// them, the next `poli dev` or `poli sync` reconciles with the draft, so
	// linking never sends the folder over it. Forgotten before the link is
	// written, so no failure past this point can leave them behind.
	await forgetBases(cwd, undefined, options.homeDir);
	await writeManifest(cwd, manifest);
	// The user chose this link: `poli dev` syncs it without asking.
	await recordLink(cwd, projectId, options.homeDir);
	if (result.created) {
		const ctx = { session, orgId: org.id, orgSlug: org.slug, projectId, projectSlug };
		try {
			await createProjectSyncer({
				cwd,
				client,
				ctx,
				homeDir: options.homeDir,
				maxNetworkAttempts: SYNC_MAX_NETWORK_ATTEMPTS,
			}).start();
		} catch (err) {
			result.syncError = err;
		}
	}
	return result;
}

/** The id of the team `--team` names, which must be one the user belongs to. */
async function resolveTeamId(
	client: ApiClient,
	session: string,
	org: Organization,
	teamSlug: string
): Promise<string> {
	const teams = await client.listTeams(session, org.id);
	const yours = teams.filter((t) => t.isMember).map((t) => oneLine(t.slug));
	const yoursText = yours.join(', ') || 'none';
	const team = teams.find((t) => t.slug === teamSlug);
	if (!team) {
		throw new UsageError(
			`Team "${oneLine(teamSlug)}" not found in "${oneLine(org.slug)}". Your teams: ${yoursText}.`
		);
	}
	if (!team.isMember) {
		throw new UsageError(
			`You are not a member of team "${oneLine(teamSlug)}": a project can be restricted only to a team you belong to. Your teams: ${yoursText}.`
		);
	}
	return team.id;
}

export interface UnlinkOptions {
	cwd?: string;
	homeDir?: string;
}

export async function executeUnlink(options: UnlinkOptions = {}): Promise<void> {
	const cwd = options.cwd ?? process.cwd();

	// The block being removed may be the invalid part: it must not block its own removal.
	const raw = await readProjectManifestJson(cwd);
	const manifest = parseManifestWithoutCloud(raw);

	if ((raw as Record<string, unknown>).cloud === undefined) {
		throw new Error('Project is not linked to any organization.');
	}

	// Forget first: once the cloud block is gone, `poli unlink` cannot be retried.
	await forgetLink(cwd, options.homeDir);
	await forgetBases(cwd, undefined, options.homeDir);
	await writeManifest(cwd, manifest);
}

export function registerLinkCommands(program: Command) {
	program
		.command('link')
		.description('Link the current project to a cloud organization')
		.option('--org <slug>', 'Organization to link to, without a prompt')
		.option(
			'--existing',
			'Link to the project of the same name if the organization already has one, without asking'
		)
		.option(
			'--project <slug>',
			'Link to the existing project of this slug (when its slug is not the one its name gives)'
		)
		.option(
			'--access <mode>',
			'Access of the project the link creates: open or restricted (default: the organization setting)'
		)
		.option(
			'--team <slug>',
			'Restrict the project the link creates to this team of yours (implies --access restricted)'
		)
		.action(
			async (opts: {
				org?: string;
				existing?: boolean;
				project?: string;
				access?: string;
				team?: string;
			}) => {
				const { default: chalk } = await import('chalk');

				let spinner: Ora | undefined;
				try {
					// Refused before any request.
					const accessFlags = parseAccessFlags(opts);
					const session = await storedSessionToken(await readCredentials());
					if (session === null) {
						console.error(chalk.red('Not logged in. Run "poli login" first.'));
						process.exitCode = ExitCode.NOT_AUTHENTICATED;
						return;
					}

					const client = createApiClient();
					const orgs = await client.getOrganizations(session);

					if (orgs.length === 0) {
						console.error(
							chalk.red('No organizations found. Create one via the dashboard first.')
						);
						process.exitCode = ExitCode.INVALID_LOCAL_STATE;
						return;
					}

					const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
					let orgSlug = opts.org;
					if (orgSlug !== undefined) {
						try {
							findOrganization(orgs, orgSlug);
						} catch (err) {
							throw new UsageError((err as Error).message);
						}
					} else {
						if (orgs.length === 1) orgSlug = orgs[0].slug;
						else if (interactive) orgSlug = await promptForOrganization(orgs);
						else {
							const slugs = orgs.map((o) => oneLine(o.slug)).join(', ');
							throw new UsageError(
								`You belong to several organizations (${slugs}). Pass \`--org <slug>\` to choose one.`
							);
						}
					}

					spinner = await startSpinner('Linking project...');
					const linked = await executeLink({
						orgSlug,
						apiClient: client,
						existing: opts.existing,
						project: opts.project,
						...accessFlags,
						confirmExisting: interactive
							? (target) => {
									spinner?.stop();
									return confirmExistingProjectPrompt(target);
								}
							: undefined,
					});
					spinner.succeed(chalk.green(`Project linked to ${oneLine(orgSlug)}`));
					if (linked.syncError !== undefined) {
						const reason =
							linked.syncError instanceof Error
								? linked.syncError.message
								: 'unknown error';
						console.error(
							chalk.red(
								`The first sync of the project's files failed: ${reason}\nRun \`poli sync\` to send them.`
							)
						);
						process.exitCode = errorToExitCode(linked.syncError);
					}
					if (linked.created && linked.access === 'restricted') {
						console.log(
							"Access: restricted. Only the organization's owners and admins, and the members and teams granted access, can see it."
						);
					}
				} catch (error) {
					const msg = error instanceof Error ? error.message : 'Link failed';
					if (spinner) {
						spinner.fail(chalk.red(msg));
					} else {
						console.error(chalk.red(msg));
					}
					process.exitCode = errorToExitCode(error);
				}
			}
		);

	program
		.command('unlink')
		.description('Remove the cloud association from the current project')
		.action(async () => {
			const { default: chalk } = await import('chalk');
			try {
				await executeUnlink();
				console.log(chalk.green('Project unlinked from cloud.'));
			} catch (error) {
				console.error(chalk.red(error instanceof Error ? error.message : 'Unlink failed'));
				process.exitCode = errorToExitCode(error);
			}
		});
}
