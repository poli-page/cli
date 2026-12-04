import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256File } from '../../src/integrity/sha256-file.js';

describe('sha256File', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'poli-sha256-'));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it('hashes a file larger than one stream chunk', async () => {
		const bytes = randomBytes(300_000);
		await writeFile(join(dir, 'big.pdf'), bytes);
		expect(await sha256File(join(dir, 'big.pdf'))).toBe(
			createHash('sha256').update(bytes).digest('hex')
		);
	});

	it('hashes an empty file', async () => {
		await writeFile(join(dir, 'empty.pdf'), '');
		expect(await sha256File(join(dir, 'empty.pdf'))).toBe(
			'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
		);
	});

	it('rejects for a missing file', async () => {
		await expect(sha256File(join(dir, 'nope.pdf'))).rejects.toMatchObject({ code: 'ENOENT' });
	});

	it('rejects for a directory', async () => {
		await expect(sha256File(dir)).rejects.toMatchObject({ code: 'EISDIR' });
	});
});
