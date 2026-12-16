import { describe, it, expect } from 'vitest';
import {
	IMAGE_EXTENSIONS,
	isAcceptedProjectPath,
	isPortableProjectPath,
	projectFileEncoding,
	toProjectFileEntries,
} from '../src/project-files.js';

describe('isAcceptedProjectPath — the file set the API accepts', () => {
	it.each([
		'poli-page.json',
		'tailwind.css',
		'templates/invoice/invoice.html',
		'templates/invoice/invoice.json',
		'templates/invoice/tailwind-additions.css',
		'templates/invoice/manifest.json',
		'templates/invoice/sections/header.html',
		'templates/invoice-2024/invoice-2024.html',
		'partials/header.html',
		'partials/blocks/footer.html',
		'assets/images/logo.png',
		'assets/images/brand/logo.svg',
		'assets/icons/check.svg',
		'assets/images/photo.jpg',
		'assets/images/photo.JPEG',
		'assets/images/anim.Gif',
		'assets/icons/check.WEBP',
		'assets/icons/check.PNG',
		'assets/images/LOGO.SVG',
		'assets/fonts/dm-sans.woff2',
		'assets/fonts/inter/inter-400.woff',
		'assets/fonts/a.ttf',
		'assets/fonts/a.OTF',
		// The `extra` text files (ADR-020 §1).
		'.gitignore',
		'.prettierignore',
		'.prettierrc.yaml',
		'.editorconfig',
		'README.md',
		'docs/guide/setup.md',
		'notes/ideas.MD',
		'package.json',
		'notes.txt',
		'docs/data.json',
	])('accepts %s', (path) => {
		expect(isAcceptedProjectPath(path)).toBe(true);
	});

	it.each([
		'.env',
		'.npmrc',
		'docs/.gitignore',
		'.vscode/notes.md',
		'node_modules/pkg/README.md',
		'dist/notes.md',
		'.cache/notes.md',
		'secret-santa.md',
		'docs/credentials.json',
		'gcp.key.json',
		'docs/service-account.txt',
		'notes/data.json',
		'notes/list.txt',
		'partials/notes.md',
		'assets/notes.md',
		'styles.css',
		'index.html',
		'templates/invoice.html',
		'templates/Invoice/Invoice.html',
		'templates/-invoice/-invoice.html',
		'templates/invoice/notes.md',
		'templates/invoice/logo.png',
		'partials/header.json',
		'partials/style.css',
		'assets/logo.png',
		'assets/images',
		'assets/fonts/readme.txt',
		'assets/fonts/inter.css',
		'assets/videos/intro.mp4',
		'assets/images/notes.sqlite',
		'assets/images/brand/logo.ai',
		'assets/images/png',
		'assets/icons/x.sh',
		'assets/icons/check.svg.exe',
		'output/invoice/a4-portrait/invoice.pdf',
		'node_modules/pkg/index.html',
		'sub/poli-page.json',
		'sub/tailwind.css',
	])('refuses %s', (path) => {
		expect(isAcceptedProjectPath(path)).toBe(false);
	});
});

describe('isPortableProjectPath: a path every OS can write', () => {
	it.each([
		'poli-page.json',
		'templates/invoice/invoice.html',
		'templates/invoice/a.b.json',
		'assets/images/console.png',
		'partials/connect.html',
	])('accepts %s', (path) => {
		expect(isPortableProjectPath(path)).toBe(true);
	});

	it.each([
		['', 'empty'],
		['/abs.html', 'leading slash'],
		['templates\\a\\a.html', 'backslash'],
		['templates/a/c:d.html', 'colon'],
		['templates//a.html', 'empty segment'],
		['templates/./a/a.html', 'dot segment'],
		['templates/../a.html', 'dot-dot segment'],
		['templates/a./a.html', 'segment ending in a dot'],
		['templates/a /a.html', 'segment ending in a space'],
		['partials/con.html', 'reserved name'],
		['partials/NUL', 'reserved name, any case'],
		['partials/Com1.part.html', 'reserved name before the first dot'],
		['assets/images/lpt9.png', 'reserved name'],
		['aux/x.html', 'reserved folder'],
	])('refuses %s (%s)', (path) => {
		expect(isPortableProjectPath(path)).toBe(false);
	});
});

describe('IMAGE_EXTENSIONS', () => {
	// The API's list (electron/image-paths.ts, poli-page/poli-page#1267): the
	// image types the engine renders. Change both together.
	it('is the image list of the API', () => {
		expect([...IMAGE_EXTENSIONS]).toEqual(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);
	});
});

describe('projectFileEncoding', () => {
	it.each([
		'assets/images/logo.png',
		'assets/images/logo.svg',
		'assets/icons/a.svg',
		'assets/fonts/a.woff2',
	])('sends %s as base64', (path) => {
		expect(projectFileEncoding(path)).toBe('base64');
	});

	it.each([
		'poli-page.json',
		'tailwind.css',
		'templates/invoice/invoice.html',
		'templates/invoice/invoice.json',
		'templates/invoice/tailwind-additions.css',
		'partials/header.html',
	])('sends %s as utf8', (path) => {
		expect(projectFileEncoding(path)).toBe('utf8');
	});
});

describe('toProjectFileEntries', () => {
	it('builds one { path, encoding, content } entry per file, sorted by path', () => {
		const files = new Map([
			['templates/invoice/invoice.html', '<h1>x</h1>'],
			['assets/images/logo.png', 'iVBORw=='],
			['poli-page.json', '{}'],
		]);
		expect(toProjectFileEntries(files)).toEqual([
			{ path: 'assets/images/logo.png', encoding: 'base64', content: 'iVBORw==' },
			{ path: 'poli-page.json', encoding: 'utf8', content: '{}' },
			{ path: 'templates/invoice/invoice.html', encoding: 'utf8', content: '<h1>x</h1>' },
		]);
	});
});
