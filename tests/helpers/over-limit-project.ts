import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PROJECT_MAX_FILES } from '../../src/project-sync.js';

/** Plants icons enough to pass the project's file limit, whatever the project already holds. */
export async function plantFilesOverLimit(projectDir: string): Promise<void> {
	const icons = join(projectDir, 'assets', 'icons');
	await mkdir(icons, { recursive: true });
	await Promise.all(
		Array.from({ length: PROJECT_MAX_FILES + 1 }, (_, i) =>
			writeFile(join(icons, `over-${i}.svg`), '<svg/>')
		)
	);
}
