import { describe, it, expect, vi, beforeEach } from 'vitest';

const selectMock = vi.fn();
vi.mock('@inquirer/prompts', () => ({ select: selectMock }));

const { conflictPrompt } = await import('../../src/commands/dev.js');

const HASH = 'a'.repeat(64);
const signal = new AbortController().signal;

describe('conflictPrompt', () => {
	beforeEach(() => {
		selectMock.mockReset();
		selectMock.mockResolvedValue('skip');
	});

	it('asks about a file this folder does not have with Skip for now as the default', async () => {
		await conflictPrompt(
			{ path: 'partials/footer.html', remoteSha256: HASH, localSha256: null, reconciled: true },
			{ signal }
		);

		const [config, context] = selectMock.mock.calls[0]!;
		expect(config.message).toBe(
			'partials/footer.html is in the cloud draft but not in this folder (deleted here, or never synced).'
		);
		expect(config.choices).toEqual([
			{ name: 'Keep mine (delete it from the draft)', value: 'mine' },
			{ name: "Take the cloud's", value: 'theirs' },
			{ name: 'Skip for now', value: 'skip' },
		]);
		expect(config.default).toBe('skip');
		expect(context).toEqual({ signal });
	});

	it('says a file found by the reconciliation differs from the cloud draft', async () => {
		await conflictPrompt(
			{ path: 'tailwind.css', remoteSha256: HASH, localSha256: 'b'.repeat(64), reconciled: true },
			{ signal }
		);

		const [config] = selectMock.mock.calls[0]!;
		expect(config.message).toBe('tailwind.css differs from the cloud draft.');
		expect(config.choices.map((c: { name: string }) => c.name)).toEqual([
			'Keep mine',
			"Take the cloud's",
			'Skip for now',
		]);
		expect(config.default).toBeUndefined();
	});

	it('says a file the sync found changed on both sides changed both here and in the cloud draft', async () => {
		await conflictPrompt(
			{ path: 'tailwind.css', remoteSha256: HASH, localSha256: 'b'.repeat(64) },
			{ signal }
		);

		expect(selectMock.mock.calls[0]![0].message).toBe(
			'tailwind.css changed both here and in the cloud draft.'
		);
	});
});
