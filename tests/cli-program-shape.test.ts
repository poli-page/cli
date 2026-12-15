/**
 * Structural regression tests for the Commander program.
 *
 * Background: the global `--version` flag (set via `program.version()`)
 * shadowed a per-subcommand `--version` flag on `render`, causing
 * `poli render --version 1.2.3` to print the CLI version instead of
 * rendering. Fix: drop `--version` from the subcommand and switch to
 * `poli render <name>@<version>` (npm-style spec).
 *
 * These tests pin the new shape so the bug cannot silently come back.
 */

import { describe, it, expect, vi } from 'vitest';
import { createProgram } from '../src/program.js';
import { createApiClient } from '../src/api-client.js';

function findCommand(name: string) {
	const program = createProgram();
	const cmd = program.commands.find((c) => c.name() === name);
	if (!cmd) throw new Error(`Command "${name}" not found`);
	return cmd;
}

describe('cli program shape — publish', () => {
	const cmd = findCommand('publish');

	it('takes no positional argument', () => {
		const args = (cmd as unknown as { registeredArguments: unknown[] }).registeredArguments;
		expect(args).toHaveLength(0);
	});

	it('exposes --env / -m, --message / -y, --yes / --json', () => {
		const flags = cmd.options.map((o) => o.flags);
		expect(flags).toEqual(
			expect.arrayContaining(['--env <name>', '-m, --message <text>', '-y, --yes', '--json'])
		);
	});
});

describe('cli program shape — render', () => {
	const cmd = findCommand('render');

	it('takes a single required positional argument (template spec)', () => {
		const args = (
			cmd as unknown as { registeredArguments: { name(): string; required: boolean }[] }
		).registeredArguments;
		expect(args).toHaveLength(1);
		expect(args[0].required).toBe(true);
	});

	it('does not expose a --version option (would clash with the global one)', () => {
		const versionOpt = cmd.options.find((o) => o.long === '--version');
		expect(versionOpt).toBeUndefined();
	});

	it('still exposes -o / -d / --no-download / --json', () => {
		const longs = cmd.options.map((o) => o.long);
		expect(longs).toEqual(
			expect.arrayContaining(['--output', '--data', '--no-download', '--json'])
		);
	});
});

// Publishing to an environment replaced the version workflow: none of these
// commands exist, and neither do the client calls they used. `renderPreview`
// called the retired `POST /v1/render/preview`; `poli preview` now calls
// `POST /v1/preview` through `previewTemplate`.
describe('cli program shape — no versions or push', () => {
	const removed = ['push', 'promote', 'unpromote', 'versions', 'checkout'];

	it.each(removed)('has no `%s` command', (name) => {
		const names = createProgram().commands.map((c) => c.name());
		expect(names).not.toContain(name);
	});

	it('`poli --help` lists none of them', () => {
		const help = createProgram().helpInformation();
		for (const name of removed) {
			expect(help).not.toMatch(new RegExp(`^ {2}${name}\\b`, 'm'));
		}
	});

	it('has `poli preview` with -o / -d / --no-open / --json', () => {
		const longs = findCommand('preview').options.map((o) => o.long);
		expect(longs).toEqual(['--output', '--data', '--no-open', '--json']);
	});

	it('keeps `poli documents preview`', () => {
		const names = findCommand('documents').commands.map((c) => c.name());
		expect(names).toContain('preview');
	});

	it.each([
		'downloadVersion',
		'pushVersion',
		'listVersions',
		'promoteVersion',
		'unpromoteVersion',
		'unpromotePreview',
		'deprecateVersion',
		'undeprecateVersion',
		'updateProject',
		'renderPreview',
	])('the API client has no `%s` call', (method) => {
		expect(createApiClient()).not.toHaveProperty(method);
	});
});

describe('cli program shape: documents proof and verify', () => {
	type Arg = { name(): string; required: boolean };
	const sub = (name: string) => {
		const cmd = findCommand('documents').commands.find((c) => c.name() === name);
		if (!cmd) throw new Error(`Command "documents ${name}" not found`);
		return cmd;
	};

	it('`documents proof` takes <id>, -o and --json', () => {
		const cmd = sub('proof');
		const args = (cmd as unknown as { registeredArguments: Arg[] }).registeredArguments;
		expect(args.map((a) => [a.name(), a.required])).toEqual([['id', true]]);
		expect(cmd.options.map((o) => o.flags)).toEqual(['-o, --output <file>', '--json']);
	});

	it('`documents verify` takes <file>, --data and --json', () => {
		const cmd = sub('verify');
		const args = (cmd as unknown as { registeredArguments: Arg[] }).registeredArguments;
		expect(args.map((a) => [a.name(), a.required])).toEqual([['file', true]]);
		expect(cmd.options.map((o) => o.flags)).toEqual(['--data <file>', '--json']);
	});
});

describe('cli program shape — init', () => {
	const cmd = findCommand('init');

	it('takes an optional positional (project name, or the starter directory)', () => {
		const args = (
			cmd as unknown as { registeredArguments: { name(): string; required: boolean }[] }
		).registeredArguments;
		expect(args).toHaveLength(1);
		expect(args[0].required).toBe(false);
	});

	it('exposes --starter, --org and --force for the starter project', () => {
		const longs = cmd.options.map((o) => o.long);
		expect(longs).toEqual(expect.arrayContaining(['--starter', '--org', '--force']));
		expect(cmd.helpInformation()).toContain('getting-started');
	});
});

describe('cli program shape: clone', () => {
	const cmd = findCommand('clone');

	it('takes <target> and an optional [dir]', () => {
		const args = (
			cmd as unknown as {
				registeredArguments: { name(): string; required: boolean }[];
			}
		).registeredArguments;
		expect(args.map((a) => [a.name(), a.required])).toEqual([
			['target', true],
			['dir', false],
		]);
		expect(cmd.usage()).toContain('<target> [dir]');
	});

	it('exposes --json', () => {
		expect(cmd.options.map((o) => o.flags)).toContain('--json');
	});
});

describe('cli program shape: sync', () => {
	const cmd = findCommand('sync');

	it('takes no positional argument', () => {
		const args = (cmd as unknown as { registeredArguments: unknown[] }).registeredArguments;
		expect(args).toHaveLength(0);
	});

	it('exposes --keep-mine <path...>, --take-theirs <path...> and --json', () => {
		expect(cmd.options.map((o) => o.flags)).toEqual(
			expect.arrayContaining(['--keep-mine <path...>', '--take-theirs <path...>', '--json'])
		);
	});
});

describe('cli program shape: link', () => {
	it('exposes --org, --existing and --project <slug>', () => {
		const flags = findCommand('link').options.map((o) => o.flags);
		expect(flags).toEqual(
			expect.arrayContaining(['--org <slug>', '--existing', '--project <slug>'])
		);
	});

	it('link exposes --access and --team', () => {
		const flags = findCommand('link').options.map((o) => o.flags);
		expect(flags).toEqual(expect.arrayContaining(['--access <mode>', '--team <slug>']));
	});
});

// `poli dev --no-preview` is the sync loop `poli watch` was: one loop, one command.
describe('cli program shape: dev replaces watch', () => {
	it('lists no `watch` command', () => {
		expect(createProgram().helpInformation()).not.toMatch(/^ {2}watch\b/m);
	});

	it.each(['watch', 'watch --debounce 100 extra'])(
		'`poli %s` exits 2 and names the replacement',
		async (line) => {
			const argv = line.split(' ');
			const saved = process.exitCode;
			const errors: string[] = [];
			const spy = vi.spyOn(console, 'error').mockImplementation((m: unknown = '') => {
				errors.push(String(m));
			});
			try {
				await createProgram().parseAsync(argv, { from: 'user' });
				expect(process.exitCode).toBe(2);
				expect(errors.join('\n')).toContain('poli watch was removed: use poli dev --no-preview');
			} finally {
				spy.mockRestore();
				process.exitCode = saved;
			}
		}
	);

	it('has `dev --no-preview`', () => {
		const cmd = findCommand('dev');
		expect(cmd.options.map((o) => o.flags)).toContain('--no-preview');
		expect(cmd.opts().preview).toBe(true);
	});
});
