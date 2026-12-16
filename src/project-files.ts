import type { ProjectFileEntry } from './api-client.js';
import { MANIFEST_FILENAME } from './constants.js';

/**
 * The project file set, shared by the draft sync (`poli dev`)
 * and `poli publish`. It mirrors the API's classifier: a path outside it is
 * refused with `400 UNSUPPORTED_FILE_TYPE`, which fails the whole request, so
 * the CLI leaves such files out instead of sending them.
 *
 * Accepted: `poli-page.json` and `tailwind.css` at the root; `.html`,
 * `.json` and `.css` files at any depth under `templates/{slug}/`; `.html`
 * files at any depth under `partials/`; `.png`, `.jpg`, `.jpeg`, `.gif`,
 * `.webp` and `.svg` files under `assets/images/` or `assets/icons/`;
 * `.woff2`, `.woff`, `.ttf` and `.otf` files under `assets/fonts/`; the
 * `extra` text files (`isExtraPath`, ADR-020 §1). Extensions match in any
 * letter case. Paths are POSIX, relative to the project root. Kept in step
 * with the API's `tryClassifyProjectFile` and the editor's `isSyncablePath`.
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

/** The API's per-file cap (`FILE_TOO_LARGE`, ADR-020 §3): a larger file is not synchronised. */
export const MAX_PROJECT_FILE_BYTES = 10 * 1024 * 1024;

/** The root files of the set that are no template, partial or asset. */
const ROOT_FILES = new Set([MANIFEST_FILENAME, 'tailwind.css']);
/** The dot-files an `extra` file may be, at the project root only. */
const EXTRA_ROOT_DOT_FILE_RE =
	/^\.(gitignore|prettierignore|editorconfig|prettierrc(\.(json|ya?ml))?)$/;
/** Build and dependency folders no `extra` file may sit under (`.cache` is a dot segment). */
const EXTRA_DENIED_FOLDER_RE = /^(node_modules|output|dist)$/;
/** The folders whose own rules decide what they hold. */
const RULED_FOLDER_RE = /^(templates|partials|assets)$/;
/** File names that likely hold a secret; they can refuse a harmless note (`secret-santa.md`). */
const SECRET_FILE_NAME_RE = /credential|secret|service-account|\.key\.json$/i;
/** A cloud key file's content: its name follows the project, so no name pattern catches it. */
const CLOUD_CREDENTIAL_CONTENT_RE = /"private_key"\s*:|"type"\s*:\s*"service_account"/;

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

/**
 * Whether `segments` (a path outside the template, partial and asset rules)
 * name an `extra` text file: the API's `isExtraFile` list (ADR-020 §1).
 */
function isExtraFile(segments: string[]): boolean {
	const [root] = segments;
	const fileName = segments[segments.length - 1];
	if (segments.length === 1 && EXTRA_ROOT_DOT_FILE_RE.test(fileName)) return true;
	const denied =
		segments.some((segment) => segment.startsWith('.')) ||
		segments.slice(0, -1).some((folder) => EXTRA_DENIED_FOLDER_RE.test(folder)) ||
		SECRET_FILE_NAME_RE.test(fileName);
	if (denied) return false;
	switch (extensionOf(fileName)) {
		case 'md':
			return !RULED_FOLDER_RE.test(root);
		case 'txt':
		case 'json':
			return segments.length === 1 || root === 'docs';
		default:
			return false;
	}
}

/** Whether an accepted path is an `extra` text file, which the API checks for UTF-8. */
export function isExtraPath(path: string): boolean {
	const [root] = path.split('/');
	return isAcceptedProjectPath(path) && !ROOT_FILES.has(path) && !RULED_FOLDER_RE.test(root);
}

/** Whether a `.json` file holds a cloud credential, which must never leave the machine. */
export function hasCredentialContent(path: string, content: string): boolean {
	return extensionOf(path) === 'json' && CLOUD_CREDENTIAL_CONTENT_RE.test(content);
}

/** The text of `bytes`, or `null` when they are not valid UTF-8. A BOM is kept. */
export function decodeUtf8Strict(bytes: Uint8Array): string | null {
	try {
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return null;
	}
}

export function isAcceptedProjectPath(path: string): boolean {
	if (ROOT_FILES.has(path)) return true;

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
	return isExtraFile(segments);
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

/**
 * Why a file of the set stays on disk only (ADR-020): over the per-file
 * cap, an `extra` file that is not UTF-8, ignored by the project's
 * `.gitignore`, or a JSON file holding a cloud credential. The API would
 * refuse the first two and the last for the whole request.
 */
export type SkipReason = 'too-large' | 'not-utf8' | 'ignored' | 'credential';

export interface SkippedFile {
	path: string;
	reason: SkipReason;
}

const SKIP_REASONS: Record<SkipReason, string> = {
	'too-large': 'it is over 10 MiB, the most a project file may be',
	'not-utf8': 'it is not UTF-8 text',
	ignored: "the project's .gitignore ignores it",
	credential: 'it holds a cloud credential',
};

/** Why a file is not synchronised, as a clause. */
export function skipReasonText(reason: SkipReason): string {
	return SKIP_REASONS[reason];
}
