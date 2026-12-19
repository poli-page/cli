import { Command } from 'commander';
import { resolveAuth } from '../../auth.js';
import { readCloudLink } from '../../manifest.js';
import { createApiClient, type ApiClient, type DocumentDescriptor } from '../../api-client.js';
import { errorToExitCode } from '../../exit-codes.js';
import { shouldEmitJson } from '../../output.js';
import {
	documentErrorMessage,
	expiryWarning,
	localDate,
	storageLabel,
} from '../../document-expiry.js';

export interface DocumentsGetOptions {
	cwd?: string;
	homeDir?: string;
	apiClient?: ApiClient;
}

export async function executeDocumentsGet(
	id: string,
	options: DocumentsGetOptions = {}
): Promise<DocumentDescriptor> {
	const cwd = options.cwd ?? process.cwd();

	const manifestOrgId = (await readCloudLink(cwd))?.orgId;

	let auth;
	try {
		auth = await resolveAuth({ manifestOrgId, homeDir: options.homeDir });
	} catch (err) {
		if (err instanceof Error && /isn't linked/i.test(err.message)) {
			throw new Error(
				'Run this command inside a linked project, or set POLI_PAGE_API_KEY for api-key mode.'
			);
		}
		throw err;
	}

	const client = options.apiClient ?? createApiClient();
	return client.getDocument(auth.authorization, auth.orgIdHeader, id);
}

export function registerDocumentsGetCommand(documents: Command): void {
	documents
		.command('get <id>')
		.description('Fetch a document descriptor (same JSON shape as `poli render`)')
		.option('--json', 'Force JSON output even in a TTY')
		.action(async (id: string, opts: { json?: boolean }) => {
			const { default: chalk } = await import('chalk');
			try {
				const doc = await executeDocumentsGet(id);

				// Pipe / --json / non-TTY → JSON. TTY → human summary. Never both.
				if (shouldEmitJson(opts)) {
					console.log(JSON.stringify(doc, null, 2));
				} else {
					printDescriptor(doc, chalk);
				}
				printExpiryWarning(doc, chalk);
			} catch (err) {
				console.log(chalk.red(documentErrorMessage(id, err, 'documents get failed')));
				process.exitCode = errorToExitCode(err);
			}
		});
}

type ChalkFn = (s: string) => string;
export type ChalkLike = Record<'green' | 'cyan' | 'yellow' | 'red' | 'gray' | 'bold' | 'dim', ChalkFn>;

export function printDescriptor(doc: DocumentDescriptor, chalk: ChalkLike): void {
	const created = localDate(doc.createdAt);
	const expires = localDate(doc.expiresAt);
	const storage = storageLabel(doc);
	const tplLabel = doc.templateSlug ?? '(unknown)';
	const orientationLabel = doc.orientation ?? '';

	console.log(chalk.green(`✓ Document ${chalk.bold(doc.documentId)}`));
	console.log(`  Template:    ${tplLabel}`);
	console.log(`  Environment: ${doc.environment}`);
	console.log(`  Format:      ${doc.format}${orientationLabel ? ' ' + orientationLabel : ''}`);
	console.log(`  Pages:       ${doc.pageCount}`);
	console.log(`  Size:        ${formatBytes(doc.sizeBytes)}`);
	console.log(`  Created:     ${created}`);
	console.log(`  Expires:     ${expires}`);
	if (storage) console.log(`  Storage:     ${storage}`);
	console.log('');
	console.log(`  PDF URL: ${chalk.cyan(doc.presignedPdfUrl)}`);

	const meta = doc.metadata ?? {};
	const keys = Object.keys(meta);
	if (keys.length > 0) {
		console.log('');
		console.log('  Metadata:');
		for (const key of keys) {
			console.log(`    ${key}: ${JSON.stringify(meta[key])}`);
		}
	}
}

/** The `⚠` line on stderr when the document is deleted in less than 5 minutes (stdout stays the summary or the JSON). */
export function printExpiryWarning(doc: DocumentDescriptor, chalk: ChalkLike): void {
	const warning = expiryWarning(doc);
	if (warning) console.error(chalk.yellow(warning));
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
