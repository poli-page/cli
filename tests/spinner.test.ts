import { describe, it, expect, vi, beforeEach } from 'vitest';

const { ora, start } = vi.hoisted(() => {
	const start = vi.fn();
	const ora = vi.fn(() => ({ start }));
	return { ora, start };
});
vi.mock('ora', () => ({ default: ora }));

import { startSpinner } from '../src/spinner.js';

/** #95: ora's stdin discarder swallowed Ctrl+C, so `poli login` could not be interrupted. */
describe('startSpinner', () => {
	beforeEach(() => {
		ora.mockClear();
		start.mockReset();
	});

	it('keeps the terminal in cooked mode so Ctrl+C stays a SIGINT', async () => {
		const spinner = { text: 'x' };
		start.mockReturnValue(spinner);

		const result = await startSpinner('Waiting for authorization…');

		expect(ora).toHaveBeenCalledWith({
			text: 'Waiting for authorization…',
			discardStdin: false,
		});
		expect(start).toHaveBeenCalledOnce();
		expect(result).toBe(spinner);
	});
});

describe('spinners of the CLI', () => {
	it('all go through startSpinner', async () => {
		const { readFileSync, readdirSync } = await import('node:fs');
		const { join } = await import('node:path');
		const walk = (dir: string): string[] =>
			readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
				e.isDirectory()
					? walk(join(dir, e.name))
					: e.name.endsWith('.ts')
						? [join(dir, e.name)]
						: []
			);
		const offenders = walk(join(import.meta.dirname, '../src'))
			.filter((f) => !f.endsWith('spinner.ts'))
			.filter((f) =>
				/import\(['"]ora['"]\)|from ['"]ora['"]/.test(
					readFileSync(f, 'utf-8').replace(/import type[^;]*;/g, '')
				)
			);
		expect(offenders).toEqual([]);
	});
});
