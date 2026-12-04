import { Command } from 'commander';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
	ApiError,
	createApiClient,
	ProofNotAvailableError,
	type ApiClient,
	type DocumentProofResult,
} from '../../api-client.js';
import { errorToExitCode } from '../../exit-codes.js';
import { oneLine, shouldEmitJson } from '../../output.js';
import { resolveDocumentsAuth } from './auth.js';
import { formatBytes, type ChalkLike } from './get.js';

export interface DocumentsProofOptions {
	cwd?: string;
	homeDir?: string;
	apiClient?: ApiClient;
	/** Where to write the compact JWS. */
	output?: string;
}

/** The proof, and the path its JWS was written to when `output` was given. */
export type DocumentsProofResult = DocumentProofResult & { path?: string };

export async function executeDocumentsProof(
	id: string,
	options: DocumentsProofOptions = {}
): Promise<DocumentsProofResult> {
	const cwd = options.cwd ?? process.cwd();
	const auth = await resolveDocumentsAuth({ cwd, homeDir: options.homeDir });
	const client = options.apiClient ?? createApiClient();

	let result: DocumentProofResult;
	try {
		result = await client.documentProof(auth.authorization, auth.orgIdHeader, id);
	} catch (err) {
		throw describeProofError(err);
	}

	if (options.output === undefined) return result;

	// The token alone, with no newline: the file is what a JOSE tool verifies.
	const path = resolve(cwd, options.output);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, result.jws, 'utf-8');
	return { ...result, path };
}

/** The proof errors, as messages that say what happened and what to do. */
export function describeProofError(err: unknown): unknown {
	if (err instanceof ProofNotAvailableError) {
		return new ProofNotAvailableError(
			'This document has no integrity proof: it was generated before hashes were recorded.',
			err.retryAfter
		);
	}
	if (err instanceof ApiError && err.code === 'PROOF_SIGNING_UNAVAILABLE') {
		return new ApiError(
			err.code,
			err.httpStatus,
			'The proof could not be signed right now. Try again in a few seconds.',
			err.retryAfter
		);
	}
	return err;
}

const NOT_RECORDED = '(not recorded)';

export function printProof(result: DocumentsProofResult, chalk: ChalkLike): void {
	const { document, hashes, engineVersion } = result.proof;
	const orNotRecorded = (value: string | null): string =>
		value === null ? NOT_RECORDED : oneLine(value);

	console.log(chalk.green(`✓ Proof of document ${chalk.bold(oneLine(document.id))}`));
	console.log(`  State:       ${document.state}`);
	console.log(`  Generated:   ${new Date(document.createdAt).toLocaleString()}`);
	console.log(`  Pages:       ${document.pageCount}`);
	console.log(`  Size:        ${formatBytes(document.sizeBytes)}`);
	console.log(`  PDF SHA-256: ${hashes.pdfSha256}`);
	console.log(`  Data hash:   ${orNotRecorded(hashes.dataSha256)}`);
	console.log(`  Bundle hash: ${orNotRecorded(hashes.bundleHash)}`);
	console.log(`  Engine:      ${orNotRecorded(engineVersion)}`);
	if (result.path !== undefined) {
		console.log(`  JWS written to ${result.path}`);
	}
}

export function registerDocumentsProofCommand(documents: Command): void {
	documents
		.command('proof <id>')
		.description(
			'Fetch the integrity proof of a document: its hashes and a signed JWS (no quota cost)'
		)
		.option('-o, --output <file>', 'Write the compact JWS to this path')
		.option('--json', 'Force JSON output even in a TTY')
		.action(async (id: string, opts: { output?: string; json?: boolean }) => {
			const { default: chalk } = await import('chalk');
			try {
				const result = await executeDocumentsProof(id, { output: opts.output });

				// Pipe / --json / non-TTY → JSON. TTY → human summary. Never both.
				if (shouldEmitJson(opts)) {
					console.log(JSON.stringify({ proof: result.proof, jws: result.jws }, null, 2));
					return;
				}
				printProof(result, chalk);
			} catch (err) {
				console.error(chalk.red(err instanceof Error ? err.message : 'documents proof failed'));
				process.exitCode = errorToExitCode(err);
			}
		});
}
