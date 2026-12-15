import { Command } from 'commander';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApiClient, type ApiClient } from '../api-client.js';
import { UsageError, errorToExitCode } from '../exit-codes.js';
import { formatOrientationSlug } from '../format-resolver.js';
import { shouldEmitJson } from '../output.js';
import { resolveWritable, safeWriteFile } from '../security/paths.js';
import { injectPreviewCsp } from './documents/preview.js';
import {
	assertKeyEnvironment,
	callEnvironment,
	parseTemplateSpec,
	prepareTemplateCall,
	validateTarget,
} from './render.js';

export interface PreviewOptions {
	cwd?: string;
	/** The environment to preview; `draft` (the default, as in `poli render`) is refused. */
	target?: string;
	output?: string;
	data?: string;
	/** Return the HTML only: no file written, nothing opened. */
	json?: boolean;
	noOpen?: boolean;
	openFn?: (path: string) => Promise<void>;
	apiClient?: ApiClient;
	homeDir?: string;
	/** Injectable for testing: the wait before the `PUBLISH_IN_PROGRESS` retry. */
	sleep?: (ms: number) => Promise<void>;
}

export interface PreviewResult {
	template: string;
	environment: string;
	html: string;
	pageCount: number;
	/** Absent in JSON mode, which writes no file. */
	outputPath?: string;
}

/**
 * `POST /v1/preview` (api-spec §11.16, G5): the preview-mode HTML of a
 * template as published in an environment. Nothing is stored or counted.
 * The HTML is written with a CSP meta, since it is opened as `file://`.
 */
export async function executePreview(
	templateName: string,
	options: PreviewOptions = {}
): Promise<PreviewResult> {
	const cwd = options.cwd ?? process.cwd();
	const target = options.target ?? 'draft';
	if (target === 'draft') {
		throw new UsageError(
			`\`poli preview\` reads a template as published in an environment: use \`${templateName}@<environment>\`. The draft renders as a PDF with \`poli render ${templateName}\` or \`poli dev\`.`
		);
	}
	validateTarget(templateName, target);

	const { entry, projectDir, project, auth, payload } = await prepareTemplateCall(templateName, {
		cwd,
		data: options.data,
		homeDir: options.homeDir,
	});

	assertKeyEnvironment(auth, templateName, target);

	const defaultRel = join(
		'output',
		entry.name,
		formatOrientationSlug(entry.format, entry.orientation),
		`${entry.name}.preview.html`
	);
	// The default path sits in the project, which a cloned repo may have
	// planted a symlink on: refuse it before the call.
	if (!options.json && !options.output) await resolveWritable(projectDir, defaultRel);

	const client = options.apiClient ?? createApiClient();
	const { html, pageCount } = await callEnvironment(
		() =>
			client.previewTemplate(auth.authorization, auth.orgIdHeader, {
				...payload,
				environment: target,
			}),
		{ project, template: entry.name, environment: target },
		options.sleep ?? sleep
	);
	const result: PreviewResult = { template: entry.name, environment: target, html, pageCount };
	if (options.json) return result;

	const content = injectPreviewCsp(html);
	let outputPath: string;
	if (options.output) {
		outputPath = resolve(cwd, options.output);
		await mkdir(dirname(outputPath), { recursive: true });
		await writeFile(outputPath, content, 'utf-8');
	} else {
		outputPath = await safeWriteFile(projectDir, defaultRel, content);
	}
	if (!options.noOpen && options.openFn) await options.openFn(outputPath);
	return { ...result, outputPath };
}

export function registerPreviewCommand(program: Command): void {
	program
		.command('preview')
		.description('Preview a published template as HTML (free, never counted)')
		.argument('<spec>', 'Template spec: `name@<environment>` (a published environment)')
		.option('-o, --output <path>', 'Write HTML to this path')
		.option('-d, --data <path>', 'JSON data file (overrides mock data)')
		.option('--no-open', 'Do not open the HTML in a browser')
		.option('--json', 'Force JSON output even in a TTY')
		.action(
			async (
				spec: string,
				opts: { output?: string; data?: string; open?: boolean; json?: boolean }
			) => {
				const { default: chalk } = await import('chalk');
				try {
					const { name, target } = parseTemplateSpec(spec);
					const emitJson = shouldEmitJson(opts);
					const result = await executePreview(name, {
						target,
						output: opts.output,
						data: opts.data,
						// A pipe gets the HTML on stdout: no file, nothing opened.
						json: emitJson,
						noOpen: opts.open === false,
						openFn: async (path) => {
							const open = await import('open');
							await open.default(path);
						},
					});

					if (emitJson) {
						console.log(
							JSON.stringify(
								{
									template: result.template,
									environment: result.environment,
									html: result.html,
									totalPages: result.pageCount,
								},
								null,
								2
							)
						);
						return;
					}
					console.log(
						chalk.green(
							`✓ Previewed ${result.template}@${result.environment} → ${result.outputPath} (${result.pageCount} page${result.pageCount === 1 ? '' : 's'})`
						)
					);
				} catch (error) {
					console.error(
						chalk.red(error instanceof Error ? error.message : 'Preview failed')
					);
					process.exitCode = errorToExitCode(error);
				}
			}
		);
}
