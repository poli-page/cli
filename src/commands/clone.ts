import { Command } from 'commander';
import { lstat, mkdir, readdir, rm, rmdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createApiClient, type ApiClient } from '../api-client.js';
import { forgetLink, recordLink, type CloudBlock } from '../cloud-link.js';
import { MANIFEST_FILENAME } from '../constants.js';
import { getSessionToken } from '../credentials.js';
import { forgetBases, writeBases, type DraftBase } from '../draft-bases.js';
import {
	checkDraftListing,
	downloadDraft,
	DraftListingError,
	localHashOf,
	sha256Hex,
} from '../draft-files.js';
import { errorToExitCode, ExitCode, UsageError } from '../exit-codes.js';
import { serializeManifest } from '../manifest.js';
import { parseManifestWithoutCloud } from '../manifest.schema.js';
import { oneLine, shouldEmitJson } from '../output.js';
import { TEMPLATE_SLUG_RE } from '../project-files.js';
import { resolveWritable, safeWriteFile } from '../security/paths.js';

export class CloneNotAllowedError extends Error {
	readonly exitCode = ExitCode.NOT_AUTHORIZED;
}

export interface CloneOptions {
	/** `<org>/<project>`, both slugs. */
	target: string;
	/** Target folder, relative to `cwd`; defaults to the project slug. */
	dir?: string;
	cwd: string;
	apiClient?: ApiClient;
	homeDir?: string;
	fetchFn?: typeof fetch;
}

export interface CloneResult {
	dir: string;
	orgSlug: string;
	projectSlug: string;
	files: number;
}

function parseTarget(target: string): { orgSlug: string; projectSlug: string } {
	const parts = target.split('/');
	if (parts.length !== 2 || !parts.every((part) => TEMPLATE_SLUG_RE.test(part))) {
		throw new UsageError(
			`Expected <org>/<project>, two slugs such as acme/invoices, got ${JSON.stringify(oneLine(target))}.`
		);
	}
	return { orgSlug: parts[0]!, projectSlug: parts[1]! };
}

/** The target must not exist, or be a real directory holding only dot files (as `git clone`). */
async function checkTarget(dir: string, label: string): Promise<boolean> {
	const stats = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
		if (err.code === 'ENOENT') return null;
		throw err;
	});
	if (!stats) return false;
	if (stats.isSymbolicLink()) {
		throw new UsageError(`"${label}" is a symbolic link. Clone into a real, empty directory.`);
	}
	if (!stats.isDirectory()) {
		throw new UsageError(`"${label}" exists and is not a directory.`);
	}
	const names = await readdir(dir);
	if (names.some((name) => !name.startsWith('.'))) {
		throw new UsageError(`Directory "${label}" is not empty. Pick another directory.`);
	}
	return true;
}

/** The draft's manifest with the CLI's own `cloud` block, serialized as the CLI writes manifests. */
function linkedManifest(bytes: Buffer, cloud: CloudBlock): string {
	let manifest;
	try {
		manifest = parseManifestWithoutCloud(JSON.parse(bytes.toString('utf-8')));
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		throw new DraftListingError(`The draft's poli-page.json is not valid: ${oneLine(reason)}`);
	}
	manifest.cloud = cloud;
	return serializeManifest(manifest);
}

/**
 * What the clone put on disk, so a failure removes exactly that: the
 * outermost folder it created, or else the files and folders it wrote into
 * an existing directory (never its dot files).
 */
class Written {
	root: string | undefined;
	private readonly entries: Array<{ path: string; folder: boolean }> = [];

	async createRoot(dir: string, label: string): Promise<void> {
		// `recursive` reports the first folder it created, if any.
		const parent = await mkdir(dirname(dir), { recursive: true });
		try {
			await mkdir(dir);
		} catch (err) {
			if (parent) await rm(parent, { recursive: true, force: true });
			if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
				throw new UsageError(`Directory "${label}" was created during the clone. Try again.`);
			}
			throw err;
		}
		this.root = parent ?? dir;
	}

	async write(dir: string, path: string, data: string | Uint8Array): Promise<void> {
		const segments = path.split('/');
		for (let i = 1; i < segments.length; i++) {
			const folder = join(dir, ...segments.slice(0, i));
			if (!(await lstat(folder).catch(() => null))) this.entries.push({ path: folder, folder: true });
		}
		await safeWriteFile(dir, path, data);
		this.entries.push({ path: join(dir, path), folder: false });
	}

	/** `rm` and `rmdir` remove a symlink itself, never what it points to. */
	async remove(): Promise<void> {
		if (this.root) {
			await rm(this.root, { recursive: true, force: true });
			return;
		}
		for (const entry of [...this.entries].reverse()) {
			if (entry.folder) await rmdir(entry.path).catch(() => {});
			else await rm(entry.path, { force: true }).catch(() => {});
		}
	}
}

/**
 * `poli clone <org>/<project> [dir]`: writes the project's cloud draft into
 * a new folder, linked to it, with a base per file, so `poli dev` syncs
 * without asking and without overwriting anyone's change. Every path and
 * byte comes from the server: all paths are checked and every file
 * downloaded and verified before the first write, and a failure removes
 * what the clone wrote.
 */
export async function executeClone(options: CloneOptions): Promise<CloneResult> {
	const { orgSlug, projectSlug } = parseTarget(options.target);
	const label = options.dir ?? projectSlug;
	const dir = resolve(options.cwd, label);
	await checkTarget(dir, label);

	const session = await getSessionToken(options.homeDir);
	const client = options.apiClient ?? createApiClient();
	const org = (await client.getOrganizations(session)).find((o) => o.slug === orgSlug);
	const project = org
		? (await client.listProjects(session, org.id)).find((p) => p.slug === projectSlug)
		: undefined;
	if (!org || !project) {
		throw new UsageError(
			`Project "${orgSlug}/${projectSlug}" not found or not visible to you.`
		);
	}
	if (project.role === 'viewer') {
		throw new CloneNotAllowedError(
			`You can only view "${orgSlug}/${projectSlug}": cloning needs edit access to the project.`
		);
	}

	const list = () => client.listDraftFiles(session, org.id, project.id);
	const files = await list();
	checkDraftListing(files);
	if (!files.some((f) => f.path === MANIFEST_FILENAME)) {
		throw new UsageError(
			`The draft of "${orgSlug}/${projectSlug}" has no ${MANIFEST_FILENAME}: there is no project to clone.`
		);
	}
	const bytes = await downloadDraft(files, list, options.fetchFn ?? fetch);

	const cloud: CloudBlock = { orgSlug, orgId: org.id, projectSlug, projectId: project.id };
	const manifest = linkedManifest(bytes.get(MANIFEST_FILENAME)!, cloud);
	const bases: Record<string, DraftBase> = {};
	for (const file of files) {
		const local =
			file.path === MANIFEST_FILENAME
				? sha256Hex(manifest)
				: localHashOf(file.path, bytes.get(file.path)!);
		bases[file.path] = { server: file.sha256, local };
	}

	const written = new Written();
	let linking = false;
	try {
		// Checked again: the downloads took time.
		if (!(await checkTarget(dir, label))) await written.createRoot(dir, label);
		for (const file of files) await resolveWritable(dir, file.path);
		for (const file of files) {
			if (file.path !== MANIFEST_FILENAME) {
				await written.write(dir, file.path, bytes.get(file.path)!);
			}
		}
		await written.write(dir, MANIFEST_FILENAME, manifest);
		linking = true;
		await writeBases(dir, project.id, bases, options.homeDir);
		await recordLink(dir, project.id, options.homeDir);
	} catch (err) {
		if (linking) {
			await forgetLink(dir, options.homeDir).catch(() => {});
			await forgetBases(dir, project.id, options.homeDir).catch(() => {});
		}
		await written.remove();
		throw err;
	}

	return { dir, orgSlug, projectSlug, files: files.length };
}

export function registerCloneCommand(program: Command) {
	program
		.command('clone')
		.description("Write a cloud project's draft into a new folder, linked to it")
		.argument('<target>', 'The project to clone, as <org>/<project> (slugs)')
		.argument('[dir]', 'Target directory (default: the project slug)')
		.option('--json', 'Print the result as JSON, even in a TTY')
		.action(async (target: string, dir: string | undefined, opts: { json?: boolean }) => {
			const { default: chalk } = await import('chalk');
			try {
				const result = await executeClone({ target, dir, cwd: process.cwd() });
				if (shouldEmitJson(opts)) {
					console.log(JSON.stringify(result, null, 2));
					return;
				}
				console.log(
					chalk.green(
						`✓ Cloned ${result.orgSlug}/${result.projectSlug} into ${result.dir} (${result.files} files)`
					)
				);
				console.log('Run `poli dev` in it.');
			} catch (error) {
				console.error(chalk.red(error instanceof Error ? error.message : 'Clone failed'));
				process.exitCode = errorToExitCode(error);
			}
		});
}
