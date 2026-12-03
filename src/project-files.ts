import type { ProjectFileEntry } from './api-client.js';
import { MANIFEST_FILENAME } from './constants.js';

/**
 * The project file set, shared by the draft sync (`poli watch`, `poli dev`)
 * and `poli publish`. It mirrors the API's classifier: a path outside it is
 * refused with `400 UNSUPPORTED_FILE_TYPE`, which fails the whole request, so
 * the CLI leaves such files out instead of sending them.
 *
 * Accepted: `poli-page.json` and `tailwind.css` at the root; `.html`,
 * `.json` and `.css` files at any depth under `templates/{slug}/`; `.html`
 * files at any depth under `partials/`; `.png`, `.jpg`, `.jpeg`, `.gif`,
 * `.webp` and `.svg` files under `assets/images/` or `assets/icons/`;
 * `.woff2`, `.woff`, `.ttf` and `.otf` files under `assets/fonts/`.
 * Extensions match in any letter case. Paths are POSIX, relative to the
 * project root.
 */
export const TEMPLATE_SLUG_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const TEMPLATE_FILE_EXTENSIONS = new Set(['html', 'json', 'css']);
const FONT_EXTENSIONS = new Set(['woff2', 'woff', 'ttf', 'otf']);
/** The image types the engine renders, as the API's list (poli-page/poli-page#1267). */
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
	'png',
	'jpg',
	'jpeg',
	'gif',
	'webp',
	'svg',
]);

function extensionOf(fileName: string): string {
	const dot = fileName.lastIndexOf('.');
	return dot === -1 ? '' : fileName.slice(dot + 1).toLowerCase();
}

/** A file path inside `assets/images/` or `assets/icons/`, accepted or not. */
export function isImageFolderPath(path: string): boolean {
	const segments = path.split('/');
	return (
		segments.length >= 3 &&
		segments[0] === 'assets' &&
		(segments[1] === 'images' || segments[1] === 'icons')
	);
}

export function isAcceptedProjectPath(path: string): boolean {
	if (path === MANIFEST_FILENAME || path === 'tailwind.css') return true;

	const segments = path.split('/');
	const [root, folder] = segments;
	const extension = extensionOf(segments[segments.length - 1]);

	// A slug holds no dot and an accepted extension needs one, so a file
	// directly under `templates/` never passes.
	if (root === 'templates') {
		return TEMPLATE_SLUG_RE.test(folder) && TEMPLATE_FILE_EXTENSIONS.has(extension);
	}
	if (root === 'partials') return extension === 'html';
	if (isImageFolderPath(path)) return IMAGE_EXTENSIONS.has(extension);
	if (root === 'assets' && segments.length >= 3) {
		return folder === 'fonts' && FONT_EXTENSIONS.has(extension);
	}
	return false;
}

// Names Windows reserves for devices, whatever the extension after them.
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A path every OS can write as given: no leading `/`, no backslash, no `:`, no
 * empty, `.` or `..` segment, no segment ending in `.` or a space (Windows
 * drops those), no Windows device name (`con`, `nul`, `com1`...) before the
 * first dot of a segment. Server-supplied paths must pass it before a write.
 */
export function isPortableProjectPath(path: string): boolean {
	if (path === '' || path.startsWith('/') || path.includes('\\') || path.includes(':')) {
		return false;
	}
	return path.split('/').every((segment) => {
		if (segment === '' || segment === '.' || segment === '..') return false;
		if (segment.endsWith('.') || segment.endsWith(' ')) return false;
		const dot = segment.indexOf('.');
		return !RESERVED_NAME_RE.test(dot === -1 ? segment : segment.slice(0, dot));
	});
}

/**
 * Everything under `assets/` (images, icons, fonts) is binary and travels as
 * base64; the rest of the accepted set is text and travels as utf8.
 */
export function projectFileEncoding(path: string): ProjectFileEntry['encoding'] {
	return path.startsWith('assets/') ? 'base64' : 'utf8';
}

export function toProjectFileEntry(path: string, content: string): ProjectFileEntry {
	return { path, encoding: projectFileEncoding(path), content };
}

/** `readAllProjectFiles` output → wire entries, sorted by path. */
export function toProjectFileEntries(files: Map<string, string>): ProjectFileEntry[] {
	return [...files]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([path, content]) => toProjectFileEntry(path, content));
}
