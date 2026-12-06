import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProgram } from '../../src/program.js';
import { executeInit } from '../../src/commands/init.js';
import { stubHome } from '../helpers/fake-home.js';
import type { TemplateIndex, TemplateManifest } from '../../src/template-importer.js';

const { selectMock } = vi.hoisted(() => ({ selectMock: vi.fn() }));
vi.mock('@inquirer/prompts', () => ({ select: selectMock }));

const { assetConflictHandler, assetConflictPrompt } = await import(
	'../../src/template-prompt.js'
);

const INDEX: TemplateIndex = {
	collections: {
		showcase: {
			title: 'Showcase',
			description: 'Production templates',
			templates: [{ name: 'invoice', description: 'Invoice' }],
		},
	},
};

const INVOICE: TemplateManifest = {
	template: { name: 'invoice', template: 'invoice.html', mock: 'invoice.json' },
	images: ['logo.png'],
	fonts: [],
};

const SOURCE: Record<string, string> = {
	'index.json': JSON.stringify(INDEX),
	'showcase/templates/invoice/manifest.json': JSON.stringify(INVOICE),
	'showcase/templates/invoice/invoice.html': '<div></div>',
	'showcase/templates/invoice/invoice.json': '{}',
	'showcase/templates/invoice/tailwind-additions.css': '',
	'showcase/assets/images/logo.png': 'TEMPLATE_LOGO',
};

describe('assetConflictPrompt', () => {
	beforeEach(() => {
		selectMock.mockReset();
	});

	it('offers keep, replace or keep both, keeping the project file by default', async () => {
		selectMock.mockResolvedValue('duplicate');

		const answer = await assetConflictPrompt({
			type: 'image',
			filename: 'logo.png',
			destPath: '/p/assets/images/logo.png',
			sourceContent: Buffer.from('a'),
			destContent: Buffer.from('b'),
		});

		expect(answer).toBe('duplicate');
		const [config] = selectMock.mock.calls[0]!;
		expect(config.message).toBe(
			'The template\'s image "logo.png" differs from the one at /p/assets/images/logo.png.'
		);
		expect(config.choices).toEqual([
			{ name: "Keep the project's file", value: 'skip' },
			{ name: "Replace it with the template's", value: 'overwrite' },
			{ name: "Keep both (the template's under a numbered name)", value: 'duplicate' },
		]);
		expect(config.default).toBe('skip');
	});

	it.each([
		[true, assetConflictPrompt],
		[false, undefined],
	])('assetConflictHandler(interactive: %s) is the prompt only in a terminal', (tty, handler) => {
		expect(assetConflictHandler(tty)).toBe(handler);
	});
});

// `poli new` and `poli init .` import into a folder that may already have a
// different file at an asset's path: asked in a terminal, kept with a warning
// otherwise.
describe.each([
	['new', ['new', 'invoice', '--from-template', 'showcase/invoice']],
	['init .', ['init', '.', '--with-template', 'showcase/invoice']],
])('poli %s with an asset conflict', (_name, argv) => {
	let projectDir: string;
	let fakeHome: string;
	let savedExitCode: typeof process.exitCode;
	let savedTTY: { stdin: boolean | undefined; stdout: boolean | undefined };
	const logoPath = () => join(projectDir, 'assets', 'images', 'logo.png');

	beforeEach(async () => {
		projectDir = await mkdtemp(join(tmpdir(), 'poli-asset-conflict-'));
		fakeHome = await mkdtemp(join(tmpdir(), 'poli-asset-conflict-home-'));
		if (argv[0] === 'new') await executeInit('.', { cwd: projectDir });
		await mkdir(join(projectDir, 'assets', 'images'), { recursive: true });
		await writeFile(logoPath(), 'PROJECT_LOGO');
		stubHome(fakeHome);
		vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) => {
				const path = url.match(/\/main\/(.+)$/)?.[1];
				const body = path === undefined ? undefined : SOURCE[path];
				return body === undefined
					? new Response('not found', { status: 404 })
					: new Response(body, { status: 200 });
			})
		);
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		savedExitCode = process.exitCode;
		process.exitCode = undefined;
		savedTTY = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
		selectMock.mockReset();
	});

	afterEach(async () => {
		process.stdin.isTTY = savedTTY.stdin as true;
		process.stdout.isTTY = savedTTY.stdout as true;
		process.exitCode = savedExitCode;
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		await rm(projectDir, { recursive: true, force: true });
		await rm(fakeHome, { recursive: true, force: true });
	});

	function setTTY(stdin: boolean, stdout: boolean) {
		process.stdin.isTTY = stdin as true;
		process.stdout.isTTY = stdout as true;
	}

	it('asks in a terminal and writes what the answer says', async () => {
		setTTY(true, true);
		selectMock.mockResolvedValue('overwrite');

		await createProgram().parseAsync(argv, { from: 'user' });

		expect(process.exitCode).toBeUndefined();
		expect(selectMock).toHaveBeenCalledTimes(1);
		expect(selectMock.mock.calls[0]![0].message).toContain('"logo.png"');
		expect(await readFile(logoPath(), 'utf-8')).toBe('TEMPLATE_LOGO');
	});

	it.each([
		['stdin', false, true],
		['stdout', true, false],
	])('keeps the project file with a warning, without asking, when %s is not a TTY', async (_s, stdin, stdout) => {
		setTTY(stdin, stdout);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		await createProgram().parseAsync(argv, { from: 'user' });

		expect(process.exitCode).toBeUndefined();
		expect(selectMock).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith(expect.stringContaining('"logo.png" already exists'));
		expect(await readFile(logoPath(), 'utf-8')).toBe('PROJECT_LOGO');
	});
});
