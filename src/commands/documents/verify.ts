import { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createApiClient, type ApiClient, type IntegrityMatch } from '../../api-client.js';
import { ExitCode, UsageError, errorToExitCode, type ExitCodeValue } from '../../exit-codes.js';
import { dataSha256 } from '../../integrity/canonical-json.js';
import { sha256File } from '../../integrity/sha256-file.js';
import { oneLine, shouldEmitJson } from '../../output.js';
import { resolveDocumentsAuth } from './auth.js';
import type { ChalkLike } from './get.js';
import { describeProofError } from './proof.js';

export interface DocumentsVerifyOptions {
	cwd?: string;
	homeDir?: string;
	apiClient?: ApiClient;
	/** A JSON file: the data the document is said to be generated from. */
	data?: string;
}

export type VerifiedMatch = IntegrityMatch & {
	/** With `--data` only: whether the data file's hash is the recorded one. */
	dataMatches?: boolean;
	/** With `--data` only: the data hash recorded at generation, `null` when none was. */
	recordedDataSha256?: string | null;
};

export interface DocumentsVerifyResult {
	/** The SHA-256 of the file. */
	sha256: string;
	matches: VerifiedMatch[];
	/** With `--data` only: the canonical hash of the data file. */
	dataSha256?: string;
	/** For the human output only: a data hash differs and the data file looks like a mock file. */
	mockFileHint?: boolean;
}

export async function executeDocumentsVerify(
	file: string,
	options: DocumentsVerifyOptions = {}
): Promise<DocumentsVerifyResult> {
	const cwd = options.cwd ?? process.cwd();

	// Everything local first: a file that cannot be hashed costs no API call.
	let sha256: string;
	try {
		sha256 = await sha256File(resolve(cwd, file));
	} catch (err) {
		throw new UsageError(`Cannot read ${file}: ${describeFsError(err)}.`);
	}
	const data = options.data === undefined ? undefined : await readDataFile(cwd, options.data);

	const auth = await resolveDocumentsAuth({ cwd, homeDir: options.homeDir });
	const client = options.apiClient ?? createApiClient();
	const found = await client.verifyIntegrity(auth.authorization, auth.orgIdHeader, sha256);

	if (data === undefined) {
		return { sha256, matches: found };
	}

	// One at a time: every proof is a signature on the API's side.
	const matches: VerifiedMatch[] = [];
	for (const match of found) {
		let recorded: string | null;
		try {
			const { proof } = await client.documentProof(
				auth.authorization,
				auth.orgIdHeader,
				match.documentId
			);
			recorded = proof.hashes.dataSha256;
		} catch (err) {
			throw describeProofError(err);
		}
		matches.push({
			...match,
			dataMatches: recorded === data.sha256,
			recordedDataSha256: recorded,
		});
	}

	// A hash that was not recorded does not differ: the hint is for one that does.
	const differs = matches.some((m) => m.dataMatches === false && m.recordedDataSha256 !== null);
	return {
		sha256,
		dataSha256: data.sha256,
		matches,
		...(differs && data.looksLikeMockFile ? { mockFileHint: true } : {}),
	};
}

async function readDataFile(
	cwd: string,
	file: string
): Promise<{ sha256: string; looksLikeMockFile: boolean }> {
	let text: string;
	try {
		text = await readFile(resolve(cwd, file), 'utf-8');
	} catch (err) {
		throw new UsageError(`Cannot read ${file}: ${describeFsError(err)}.`);
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new UsageError(`${file} is not valid JSON.`);
	}
	let sha256: string;
	try {
		sha256 = dataSha256(value);
	} catch (err) {
		if (!(err instanceof TypeError)) throw err;
		throw new UsageError(
			`${file} has no canonical form (a string in it is not well-formed Unicode), so it has no data hash.`
		);
	}
	// The shape `poli render -d` unwraps before sending (`unwrapMockJson`).
	const inner = (value as { data?: unknown } | null)?.data;
	const looksLikeMockFile =
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value) &&
		typeof inner === 'object' &&
		inner !== null;
	return { sha256, looksLikeMockFile };
}

function describeFsError(err: unknown): string {
	const code = (err as NodeJS.ErrnoException | null)?.code;
	if (code === 'ENOENT') return 'no such file';
	if (code === 'EISDIR') return 'it is a directory';
	if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
	return code ?? 'the file could not be read';
}

/** `0` when a document matches and, with `--data`, every match's data hash does too. */
export function verifyExitCode(result: DocumentsVerifyResult): ExitCodeValue {
	if (result.matches.length === 0) return ExitCode.INCONSISTENT;
	if (result.matches.some((m) => m.dataMatches === false)) return ExitCode.INCONSISTENT;
	return ExitCode.SUCCESS;
}

/** The `--json` payload: `{ sha256, matches, dataSha256? }`. */
export function formatVerifyJson(result: DocumentsVerifyResult): unknown {
	const { mockFileHint: _hint, ...json } = result;
	return json;
}

export function printVerify(result: DocumentsVerifyResult, file: string, chalk: ChalkLike): void {
	const { matches } = result;
	if (matches.length === 0) {
		console.log(
			chalk.red('✗ No document of the projects you can reach has this exact content.')
		);
		console.log(`  SHA-256: ${result.sha256}`);
		console.log(
			'  A file changed after its generation (signed, compressed, merged) no longer matches.'
		);
		return;
	}

	const count = `${matches.length} document${matches.length === 1 ? '' : 's'}`;
	if (matches.some((m) => m.dataMatches === false)) {
		console.log(chalk.red(`✗ ${file} matches ${count}, but not the data file`));
	} else {
		console.log(chalk.green(`✓ ${file} matches ${count}`));
	}
	console.log(`  SHA-256: ${result.sha256}`);

	for (const match of matches) {
		console.log('');
		console.log(`  ${chalk.bold(oneLine(match.documentId))}`);
		console.log(
			`    Project:     ${match.projectSlug === null ? '(none)' : oneLine(match.projectSlug)}`
		);
		console.log(
			`    Template:    ${match.templateSlug === null ? '(unknown)' : oneLine(match.templateSlug)}`
		);
		console.log(`    Environment: ${oneLine(match.environment)}`);
		console.log(`    Generated:   ${new Date(match.createdAt).toLocaleString()}`);
		console.log(`    State:       ${match.state}`);
		if (match.dataMatches !== undefined) {
			const data = match.dataMatches
				? 'matches'
				: match.recordedDataSha256 === null
					? 'not recorded'
					: 'differs';
			console.log(`    Data:        ${data}`);
		}
	}

	if (result.mockFileHint) {
		console.log('');
		console.log(
			'  The data file has a top-level "data" object, like a mock file. `poli render -d` sends'
		);
		console.log('  that inner object: verify with a file holding it alone.');
	}
}

export function registerDocumentsVerifyCommand(documents: Command): void {
	documents
		.command('verify <file>')
		.description(
			'Tell whether a local PDF is a document of your organization, unchanged since its generation (the file is hashed here, never uploaded)'
		)
		.option('--data <file>', 'Also check that the document was generated from this JSON data')
		.option('--json', 'Force JSON output even in a TTY')
		.action(async (file: string, opts: { data?: string; json?: boolean }) => {
			const { default: chalk } = await import('chalk');
			try {
				const result = await executeDocumentsVerify(file, { data: opts.data });

				// Pipe / --json / non-TTY → JSON. TTY → human summary. Never both.
				if (shouldEmitJson(opts)) {
					console.log(JSON.stringify(formatVerifyJson(result), null, 2));
				} else {
					printVerify(result, file, chalk);
				}
				const exitCode = verifyExitCode(result);
				if (exitCode !== ExitCode.SUCCESS) process.exitCode = exitCode;
			} catch (err) {
				console.error(chalk.red(err instanceof Error ? err.message : 'documents verify failed'));
				process.exitCode = errorToExitCode(err);
			}
		});
}
