import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/**
 * SHA-256 (lowercase hex) of a file's bytes, read as a stream: a PDF of
 * hundreds of megabytes is never held in memory. Rejects with the `fs` error
 * (`ENOENT`, `EISDIR`, ...).
 */
export async function sha256File(path: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) {
		hash.update(chunk as Buffer);
	}
	return hash.digest('hex');
}
