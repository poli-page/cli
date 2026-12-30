import { Command } from 'commander';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { resolveAuth } from '../../auth.js';
import { readCloudLink } from '../../manifest.js';
import {
	createApiClient,
	type ApiClient,
	type DocumentThumbnailOptions,
} from '../../api-client.js';
import { errorToExitCode, UsageError } from '../../exit-codes.js';
import { shouldEmitJson } from '../../output.js';
import { resolveInside, resolveWritable, safeWriteFile } from '../../security/paths.js';
import { assertDocumentId } from './document-id.js';
import { documentErrorMessage } from '../../document-expiry.js';
import { startSpinner } from '../../spinner.js';

export interface DocumentsThumbnailsOptions {
	cwd?: string;
	homeDir?: string;
	apiClient?: ApiClient;
	shortSide?: number;
	format?: 'png' | 'jpeg';
	quality?: number;
	pages?: number[];
	output?: string;
}

export interface DocumentsThumbnailFile {
	page: number;
	path: string;
	width: number;
	height: number;
	contentType: string;
}

export async function executeDocumentsThumbnails(
	id: string,
	options: DocumentsThumbnailsOptions = {}
): Promise<DocumentsThumbnailFile[]> {
	const cwd = options.cwd ?? process.cwd();
	assertDocumentId(id);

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

	const apiOptions: DocumentThumbnailOptions = {};
	if (options.shortSide !== undefined) apiOptions.shortSide = options.shortSide;
	if (options.format !== undefined) apiOptions.format = options.format;
	if (options.quality !== undefined) apiOptions.quality = options.quality;
	if (options.pages !== undefined) apiOptions.pages = options.pages;

	// The file names come with the response; their folder can be refused
	// before the request.
	if (!options.output) await resolveInside(cwd, join('output', 'thumbnails', id));

	const thumbnails = await client.documentThumbnails(
		auth.authorization,
		auth.orgIdHeader,
		id,
		apiOptions
	);

	// The page number from the API becomes a file name.
	const names: string[] = [];
	for (const thumb of thumbnails) {
		if (!Number.isInteger(thumb.page) || thumb.page <= 0) {
			throw new Error(`Refusing thumbnail with invalid page ${JSON.stringify(thumb.page)}.`);
		}
		const name = `page-${thumb.page}.${extensionForContentType(thumb.contentType)}`;
		if (!options.output) await resolveWritable(cwd, join('output', 'thumbnails', id, name));
		names.push(name);
	}

	const outputDir = options.output ? resolve(cwd, options.output) : undefined;
	if (outputDir) await mkdir(outputDir, { recursive: true });

	const results: DocumentsThumbnailFile[] = [];
	for (const [i, thumb] of thumbnails.entries()) {
		const name = names[i];
		const data = Buffer.from(thumb.data, 'base64');
		let filePath: string;
		if (outputDir) {
			filePath = join(outputDir, name);
			await writeFile(filePath, data);
		} else {
			filePath = await safeWriteFile(cwd, join('output', 'thumbnails', id, name), data);
		}
		results.push({
			page: thumb.page,
			path: filePath,
			width: thumb.width,
			height: thumb.height,
			contentType: thumb.contentType,
		});
	}

	return results;
}

function extensionForContentType(contentType: string): string {
	if (contentType.includes('jpeg')) return 'jpeg';
	if (contentType.includes('jpg')) return 'jpg';
	return 'png';
}

function parsePages(value: string): number[] {
	return value
		.split(',')
		.map((s) => Number.parseInt(s.trim(), 10))
		.filter((n) => Number.isFinite(n) && n > 0);
}

export function registerDocumentsThumbnailsCommand(documents: Command): void {
	documents
		.command('thumbnails <id>')
		.description(
			'Regenerate thumbnails from a stored document (paid plans; no quota cost)'
		)
		.option(
			'--short-side <px>',
			'Short side of each page in pixels, 50-2000 (default 400)',
			(v) => Number.parseInt(v, 10)
		)
		.option('-w, --width <px>', 'Deprecated name of --short-side', (v) =>
			Number.parseInt(v, 10)
		)
		.option('-f, --format <format>', 'png or jpeg (default jpeg)')
		.option('-q, --quality <n>', 'JPEG quality 1-100', (v) => Number.parseInt(v, 10))
		.option('--pages <list>', 'Comma-separated page numbers (e.g. "1,3")', parsePages)
		.option('-o, --output <dir>', 'Output directory')
		.option('--json', 'Force JSON output even in a TTY')
		.action(
			async (
				id: string,
				opts: {
					shortSide?: number;
					width?: number;
					format?: 'png' | 'jpeg';
					quality?: number;
					pages?: number[];
					output?: string;
					json?: boolean;
				}
			) => {
				const { default: chalk } = await import('chalk');

				if (opts.width !== undefined) {
					if (opts.shortSide !== undefined) {
						const err = new UsageError(
							'--width is the deprecated name of --short-side: pass --short-side only.'
						);
						console.error(chalk.red(err.message));
						process.exitCode = errorToExitCode(err);
						return;
					}
					console.warn('⚠ --width is deprecated: use --short-side.');
				}

				const emitJson = shouldEmitJson(opts);
				const spinner = emitJson
					? null
					: await startSpinner(`Generating thumbnails for ${id}…`);
				try {
					const results = await executeDocumentsThumbnails(id, {
						shortSide: opts.shortSide ?? opts.width,
						format: opts.format,
						quality: opts.quality,
						pages: opts.pages,
						output: opts.output,
					});

					if (emitJson) {
						console.log(JSON.stringify(results, null, 2));
						return;
					}

					const summary = results
						.map((r) => `  ${r.width}×${r.height} → ${r.path}`)
						.join('\n');
					spinner!.succeed(
						chalk.green(`${results.length} thumbnail(s) generated:\n${summary}`)
					);
				} catch (err) {
					const message = chalk.red(documentErrorMessage(id, err, 'Thumbnails failed'));
					if (spinner) {
						spinner.fail(message);
					} else {
						console.error(message);
					}
					process.exitCode = errorToExitCode(err);
				}
			}
		);
}
