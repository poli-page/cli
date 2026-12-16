import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import picomatch from 'picomatch';

/** Whether a project-relative POSIX path (a folder when `isDirectory`) is ignored. */
export type GitignoreMatcher = (path: string, isDirectory: boolean) => boolean;

interface Rule {
	matches: (path: string) => boolean;
	negated: boolean;
	directoryOnly: boolean;
}

function parseRule(line: string): Rule | null {
	let pattern = line.trimEnd();
	if (!pattern || pattern.startsWith('#')) return null;
	const negated = pattern.startsWith('!');
	if (negated) pattern = pattern.slice(1);
	const directoryOnly = pattern.endsWith('/');
	if (directoryOnly) pattern = pattern.slice(0, -1);
	if (!pattern) return null;
	// A pattern with a slash is anchored to the project root; one without matches at any depth.
	const anchored = pattern.includes('/');
	const glob = anchored ? pattern.replace(/^\//, '') : `**/${pattern}`;
	// `strictSlashes`: `docs/**` matches what is inside `docs`, not `docs` itself, as in git.
	const matches = picomatch(glob, { dot: true, nonegate: true, strictSlashes: true });
	return { matches, negated, directoryOnly };
}

/**
 * The matcher of a project's root `.gitignore` text, the same as the
 * editor's (`electron/gitignore.ts`): the last rule matching a path decides,
 * a `!` rule re-includes, a trailing `/` limits a rule to folders. The walk
 * skips an ignored folder whole, so a file inside one is never asked about,
 * as in git. Nested `.gitignore` files are not read.
 */
export function parseGitignore(text: string): GitignoreMatcher {
	const rules = text
		.split(/\r?\n/)
		.map(parseRule)
		.filter((rule): rule is Rule => rule !== null);
	return (path, isDirectory) =>
		rules.reduce(
			(ignored, rule) =>
				(!rule.directoryOnly || isDirectory) && rule.matches(path)
					? !rule.negated
					: ignored,
			false
		);
}

/**
 * The matcher of the project's root `.gitignore`, honoured by every walk:
 * a file it ignores is never synced or published (ADR-020 §1). No file
 * (or a symlink): nothing is ignored.
 */
export async function readProjectGitignore(cwd: string): Promise<GitignoreMatcher> {
	const path = join(cwd, '.gitignore');
	const stats = await lstat(path).catch(() => null);
	if (!stats?.isFile()) return () => false;
	return parseGitignore(await readFile(path, 'utf-8'));
}

/** Whether `matcher` ignores `path` or one of its folders. */
export function isGitignored(matcher: GitignoreMatcher, path: string): boolean {
	const segments = path.split('/');
	return segments.some((_, i) =>
		matcher(segments.slice(0, i + 1).join('/'), i < segments.length - 1)
	);
}
