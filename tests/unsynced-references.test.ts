import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseGitignore, isGitignored } from '../src/gitignore.js';
import { shortBundleHash } from '../src/commands/publish.js';
import { findUnsyncedReferences, UnsyncedReferenceError } from '../src/unsynced-references.js';
import { errorToExitCode } from '../src/exit-codes.js';

describe('parseGitignore', () => {
	const ignores = parseGitignore('# notes\nprivate/\n*.log\n/build\n!keep.log\ndocs/**\n');

	it.each([
		['private', true, true],
		['docs/private', true, true],
		['private', false, false],
		['debug.log', false, true],
		['a/debug.log', false, true],
		['keep.log', false, false],
		['build', true, true],
		['a/build', true, false],
		['docs/x.md', false, true],
		['docs', true, false],
	])('%s (folder: %s) ignored: %s', (path, isDirectory, expected) => {
		expect(ignores(path, isDirectory)).toBe(expected);
	});

	it('ignores a file under an ignored folder', () => {
		expect(isGitignored(ignores, 'private/notes.md')).toBe(true);
		expect(isGitignored(ignores, 'notes/private.md')).toBe(false);
	});
});

describe('shortBundleHash', () => {
	it('strips either form of the prefix', () => {
		expect(shortBundleHash(`sha256:${'a'.repeat(64)}`)).toBe('a'.repeat(12));
		expect(shortBundleHash(`sha256-v2:${'b'.repeat(64)}`)).toBe('b'.repeat(12));
	});
});

describe('findUnsyncedReferences', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'poli-refs-'));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it('names a poli-asset, a custom icon and a font left out, with where they are named', async () => {
		const contents = new Map([
			[
				'templates/invoice/invoice.html',
				'<img class="a" poli-asset="images/big.png"><img poli-asset="images/ok.png">' +
					'<poli-icon library="brand" name="logo"></poli-icon><img poli-asset="{{ logo }}">',
			],
			['partials/footer.html', "<img poli-asset='images/private/sig.png'>"],
			['poli-page.json', JSON.stringify({ fonts: [{ src: 'fonts/Noto.ttf' }] })],
			['assets/images/ok.png', 'b64'],
		]);
		await writeFile(join(dir, '.gitignore'), 'private/\n');
		await mkdir(join(dir, 'assets', 'images', 'private'), { recursive: true });
		await writeFile(join(dir, 'assets', 'images', 'private', 'sig.png'), 'x');

		const refs = await findUnsyncedReferences(dir, {
			contents,
			skipped: [
				{ path: 'assets/images/big.png', reason: 'too-large' },
				{ path: 'assets/icons/brand/logo.svg', reason: 'ignored' },
				{ path: 'assets/fonts/Noto.ttf', reason: 'too-large' },
			],
		});

		expect(refs).toEqual([
			{
				path: 'assets/images/big.png',
				reason: 'too-large',
				from: 'templates/invoice/invoice.html',
			},
			{
				path: 'assets/icons/brand/logo.svg',
				reason: 'ignored',
				from: 'templates/invoice/invoice.html',
			},
			{
				path: 'assets/images/private/sig.png',
				reason: 'ignored',
				from: 'partials/footer.html',
			},
			{ path: 'assets/fonts/Noto.ttf', reason: 'too-large', from: 'poli-page.json' },
		]);
		const err = new UnsyncedReferenceError(refs);
		expect(errorToExitCode(err)).toBe(2);
		expect(err.message).toContain(
			'assets/images/big.png (named in templates/invoice/invoice.html)'
		);
	});

	it('names nothing for a file that is synced or missing', async () => {
		const refs = await findUnsyncedReferences(dir, {
			contents: new Map([['templates/a/a.html', '<img poli-asset="images/missing.png">']]),
			skipped: [],
		});
		expect(refs).toEqual([]);
	});
});
