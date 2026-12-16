import { Command } from 'commander';
import type { ApiClient } from '../api-client.js';
import { resolveCloudContext } from '../cloud-context.js';
import { confirmLinkPrompt, type LinkTarget } from '../cloud-link.js';
import { readBases, readPending } from '../draft-bases.js';
import { resolveConflicts, type Conflict } from '../draft-files.js';
import { errorToExitCode, ExitCode, UsageError } from '../exit-codes.js';
import { readProjectManifest } from '../manifest.js';
import { oneLine, shouldEmitJson } from '../output.js';
import {
	createProjectSyncer,
	readSyncableFiles,
	SyncConflictError,
	UnresolvedConflictsError,
	type NotSynchronised,
	type ProjectSyncOutcome,
} from '../project-sync.js';
import { UnsyncedReferenceError } from '../unsynced-references.js';

export interface SyncOptions {
	cwd: string;
	/** Conflicts to settle with the local file (`--keep-mine`). */
	keepMine: string[];
	/** Conflicts to settle with the cloud draft's file (`--take-theirs`). */
	takeTheirs: string[];
	apiClient?: ApiClient;
	homeDir?: string;
	/** Asks before the first sync of an unconfirmed folder; absent, such a folder is refused. */
	confirmLink?: (target: LinkTarget) => Promise<boolean>;
	/** Stops the sync between requests and during a network backoff (SIGINT, SIGTERM). */
	signal?: AbortSignal;
}

/**
 * Network attempts per sync request: 1 + 2 + 4 + 8 = 15 s of backoff, then
 * `poli sync` exits 3, so a script or a CI job does not hang on a network
 * that is down.
 */
export const SYNC_MAX_NETWORK_ATTEMPTS = 5;

export interface SyncResult {
	/** Files sent to the draft (added, modified or deleted). */
	synced: number;
	/** Conflicts still open, sorted by path: their files were not synced. */
	conflicts: Conflict[];
	/** Files of the set left out (ADR-020), and the references to them, which exit 2. */
	notSynchronised: NotSynchronised;
}

function quoted(paths: string[]): string {
	return paths.map((path) => JSON.stringify(oneLine(path))).join(', ');
}

/**
 * `poli sync`: one sync of the folder with its cloud draft (reconciled
 * first when the folder has no bases), the conflicts named by the flags
 * settled (`resolveConflicts`), then one more sync to send what settling
 * them left to send. Every path a flag names must be an open conflict:
 * one that cannot be is refused before any request (`couldBeInConflict`),
 * one that turns out not to be, before any flag is applied. Returns the
 * conflicts still open, which the command reports with exit code 7.
 */
export async function executeSync(options: SyncOptions): Promise<SyncResult> {
	const keepMine = [...new Set(options.keepMine)];
	const takeTheirs = [...new Set(options.takeTheirs)];
	const both = keepMine.filter((path) => takeTheirs.includes(path));
	if (both.length > 0) {
		throw new UsageError(
			`${quoted(both)} given to both --keep-mine and --take-theirs: choose one for each file.`
		);
	}

	const { cwd, homeDir } = options;
	const flagged = [
		...keepMine.map((path) => ({ path, choice: 'mine' as const })),
		...takeTheirs.map((path) => ({ path, choice: 'theirs' as const })),
	];
	const { impossible, pending } = await notConflictCandidates(
		cwd,
		flagged.map((f) => f.path),
		homeDir
	);
	if (impossible.length > 0) {
		const inConflict =
			pending.length > 0
				? `The files in conflict at the last sync are ${quoted(pending)}.`
				: 'Run `poli sync` to see the files in conflict.';
		throw new UsageError(`Not in conflict: ${quoted(impossible)}. ${inConflict}`);
	}

	const { client, ctx } = await resolveCloudContext({
		cwd,
		apiClient: options.apiClient,
		homeDir,
		confirmLink: options.confirmLink,
	});
	const syncer = createProjectSyncer({
		cwd,
		client,
		ctx,
		homeDir,
		signal: options.signal,
		maxNetworkAttempts: SYNC_MAX_NETWORK_ATTEMPTS,
	});

	const synced = new Set<string>();
	/** One sync: what it sent, and the conflicts it leaves open (none when it went through). */
	async function attempt(
		run: () => Promise<ProjectSyncOutcome>
	): Promise<{ changed: boolean; open: Conflict[] }> {
		let outcome: ProjectSyncOutcome;
		let open: Conflict[] = [];
		try {
			outcome = await run();
		} catch (err) {
			if (!(err instanceof SyncConflictError)) throw err;
			outcome = err.outcome;
			open = err.conflicts;
		}
		for (const path of outcome.changedPaths) synced.add(path);
		return { changed: outcome.changed, open };
	}

	let first = await attempt(() => syncer.start());
	if (!first.changed && first.open.length > 0) {
		// The API refuses a sync whole: refused for new conflicts, it sent
		// nothing. They are paused now, so this one sends every other change
		// and reports them again.
		first = await attempt(() => syncer.sync());
	}
	const open = first.open;
	if (flagged.length === 0) {
		return { synced: synced.size, conflicts: open, notSynchronised: syncer.notSynchronised() };
	}

	const atConflict = new Map(open.map((c) => [c.path, c]));
	const unknown = flagged.filter((f) => !atConflict.has(f.path)).map((f) => f.path);
	if (unknown.length > 0) {
		const inConflict =
			open.length > 0
				? `The files in conflict are ${quoted(open.map((c) => c.path))}.`
				: 'No file is in conflict.';
		throw new UsageError(`Not in conflict: ${quoted(unknown)}. ${inConflict}`);
	}

	const resolutions = flagged.map((f) => ({
		...f,
		remoteSha256: atConflict.get(f.path)!.remoteSha256,
	}));
	const left = new Set(
		(await resolveConflicts(ctx, cwd, client, resolutions, homeDir)).map((c) => c.path)
	);
	syncer.resume(resolutions.map((r) => r.path).filter((path) => !left.has(path)));
	// Sends the kept files, and reports any conflict still open: those not
	// flagged, and a file that moved again since it was reported.
	const { open: stillOpen } = await attempt(() => syncer.sync());
	return {
		synced: synced.size,
		conflicts: stillOpen,
		notSynchronised: syncer.notSynchronised(),
	};
}

/**
 * The flagged paths that cannot be in conflict (and the pending ones), read from the disk and the
 * base store only, so a typo is refused before any request. With bases, a
 * sync reports a conflict only for a path it sends (changed, deleted or
 * added since the base) or one already pending; anything else is not one.
 * A folder with no bases (or not linked) checks nothing here: the sync
 * reconciles it first.
 */
async function notConflictCandidates(
	cwd: string,
	paths: string[],
	homeDir: string | undefined
): Promise<{ impossible: string[]; pending: string[] }> {
	const none = { impossible: [], pending: [] };
	if (paths.length === 0) return none;
	const projectId = (await readProjectManifest(cwd)).cloud?.projectId;
	if (!projectId) return none;
	const bases = await readBases(cwd, projectId, homeDir);
	if (!bases) return none;
	const pendingPaths = ((await readPending(cwd, projectId, homeDir)) ?? []).map((p) => p.path);
	const pending = new Set(pendingPaths);
	const local = await readSyncableFiles(cwd);
	const impossible = paths.filter((path) => {
		if (pending.has(path)) return false;
		const base = bases[path];
		const hash = local.hashes.get(path);
		if (base) return hash !== undefined && hash === base.local;
		return hash === undefined;
	});
	return { impossible, pending: pendingPaths };
}

/**
 * Commander keeps a leading `--` as the first value of a variadic option:
 * `--keep-mine -- a b` gives `['--', 'a', 'b']`. The `--` is there so no
 * path is read as a flag (`UnresolvedConflictsError` prints it), not a path.
 */
function flagPaths(flag: string, values: string[] | undefined): string[] {
	if (values === undefined) return [];
	const paths = values[0] === '--' ? values.slice(1) : values;
	if (paths.length === 0) throw new UsageError(`${flag} needs at least one path.`);
	return paths;
}

export interface SyncCommandOptions {
	keepMine?: string[];
	takeTheirs?: string[];
	json?: boolean;
}

/**
 * The `poli sync` command: runs `executeSync`, prints the result (JSON with
 * `--json` or when piped) and sets the exit code: 7 with the conflicts left
 * and the commands that settle them on stderr.
 */
export async function runSync(
	opts: SyncCommandOptions,
	options: Omit<SyncOptions, 'keepMine' | 'takeTheirs'>
): Promise<void> {
	const { default: chalk } = await import('chalk');
	try {
		const result = await executeSync({
			...options,
			keepMine: flagPaths('--keep-mine', opts.keepMine),
			takeTheirs: flagPaths('--take-theirs', opts.takeTheirs),
		});
		if (shouldEmitJson(opts)) {
			const conflicts = result.conflicts.map(({ path, remoteSha256 }) => ({ path, remoteSha256 }));
			const { skipped } = result.notSynchronised;
			console.log(JSON.stringify({ synced: result.synced, conflicts, skipped }, null, 2));
		} else if (result.synced > 0) {
			console.log(chalk.green(`✓ Synced ${result.synced} file(s) to the cloud draft`));
		} else if (result.conflicts.length === 0) {
			console.log(chalk.green('✓ The cloud draft is up to date'));
		}
		if (result.conflicts.length > 0) {
			console.error(chalk.yellow(new UnresolvedConflictsError(result.conflicts).message));
			process.exitCode = ExitCode.CONFLICT;
		}
		// The rest is synced; the cloud render of these templates would miss a file.
		const { references } = result.notSynchronised;
		if (references.length > 0) {
			const error = new UnsyncedReferenceError(references);
			console.error(chalk.red(error.message));
			process.exitCode ??= error.exitCode;
		}
	} catch (error) {
		console.error(chalk.red(error instanceof Error ? error.message : 'Sync failed'));
		process.exitCode = errorToExitCode(error);
	}
}

export function registerSyncCommand(program: Command) {
	program
		.command('sync')
		.description(
			'Sync the folder with its cloud draft once, and settle conflicts with --keep-mine or --take-theirs'
		)
		.option('--keep-mine <path...>', 'Settle these conflicts with your files')
		.option('--take-theirs <path...>', "Settle these conflicts with the cloud draft's files")
		.option('--json', 'Print the result as JSON, even in a TTY')
		.action(async (opts: SyncCommandOptions) => {
			const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
			// Ctrl-C or a TERM stops the sync between requests and cuts a
			// network backoff short; a second one exits at once. Either way the
			// exit code is the shell's for that signal.
			const controller = new AbortController();
			let signalExitCode: number | undefined;
			const stopOn = (code: number) => () => {
				if (controller.signal.aborted) process.exit(code);
				signalExitCode = code;
				controller.abort();
			};
			const onInt = stopOn(130);
			const onTerm = stopOn(143);
			process.on('SIGINT', onInt);
			process.on('SIGTERM', onTerm);
			try {
				await runSync(opts, {
					cwd: process.cwd(),
					confirmLink: interactive ? confirmLinkPrompt : undefined,
					signal: controller.signal,
				});
			} finally {
				process.removeListener('SIGINT', onInt);
				process.removeListener('SIGTERM', onTerm);
			}
			if (signalExitCode !== undefined) process.exitCode = signalExitCode;
		});
}
