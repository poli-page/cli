import { z } from 'zod';
import { isOrientation, isPageFormat, ORIENTATIONS, PAGE_FORMATS } from './format-resolver.js';
import { TEMPLATE_SLUG_RE } from './project-files.js';
import { assertSafeRelativePath } from './security/paths.js';

// These fields become paths: `templates/<name>/<template>`, the mock read
// sent as render data, and `output/<name>/<format>-<orientation>/`.
function safeRelativePath(field: string) {
	return z.string().superRefine((p, ctx) => {
		try {
			assertSafeRelativePath(p, field);
		} catch (err) {
			ctx.addIssue({ code: 'custom', message: (err as Error).message });
		}
	});
}

/** The longest locale tag the API takes. */
const MAX_LOCALE_LENGTH = 35;

/**
 * A BCP 47 language tag, as the API checks it: one `Intl.getCanonicalLocales`
 * accepts, at most `MAX_LOCALE_LENGTH` characters.
 */
export function isLocaleTag(value: unknown): value is string {
	if (typeof value !== 'string' || value.length === 0 || value.length > MAX_LOCALE_LENGTH) {
		return false;
	}
	try {
		return Intl.getCanonicalLocales(value).length === 1;
	} catch {
		return false;
	}
}

const localeSchema = z.string().refine(isLocaleTag, {
	message: `expected a BCP 47 language tag such as "en-US" (at most ${MAX_LOCALE_LENGTH} characters)`,
});

const fontEntrySchema = z
	.object({
		family: z.string(),
		src: z.string(),
		weight: z.number(),
		style: z.string().optional(),
	})
	.passthrough();

const templateEntrySchema = z
	.object({
		name: z.string().regex(TEMPLATE_SLUG_RE, {
			message: 'expected a slug of lowercase letters, digits and "-"',
		}),
		template: safeRelativePath('template'),
		mock: safeRelativePath('mock'),
		format: z
			.string()
			.refine(isPageFormat, { message: `expected one of ${PAGE_FORMATS.join(', ')}` })
			.optional(),
		orientation: z
			.string()
			.refine(isOrientation, { message: `expected ${ORIENTATIONS.join(' or ')}` })
			.optional(),
		locale: localeSchema.optional(),
	})
	.passthrough();

// Both ids become path segments of the API calls made with the session. The
// shape is enough for that; z.uuid() would also pin the version and variant.
const cloudIdSchema = z.guid({ error: 'must be a UUID' });

const cloudSchema = z
	.object({
		orgSlug: z.string(),
		orgId: cloudIdSchema.optional(),
		projectSlug: z.string().optional(),
		projectId: cloudIdSchema,
		apiUrl: z.string().optional(),
	})
	.passthrough();

const projectSchema = z
	.object({
		name: z.string(),
		description: z.string().optional(),
	})
	.passthrough();

const engineSchema = z
	.object({
		paginationOptions: z
			.object({
				orphanThreshold: z.number().optional(),
			})
			.passthrough()
			.optional(),
	})
	.passthrough();

export const manifestSchema = z
	.object({
		project: projectSchema,
		locale: localeSchema.optional(),
		engine: engineSchema.optional(),
		fonts: z.array(fontEntrySchema).optional(),
		templates: z.array(templateEntrySchema).optional(),
		cloud: cloudSchema.optional(),
	})
	.passthrough();

export type PoliPageManifest = z.infer<typeof manifestSchema>;

export interface ManifestValidationIssue {
	path: string;
	message: string;
}

export class ManifestValidationError extends Error {
	constructor(
		message: string,
		public readonly issues: ManifestValidationIssue[]
	) {
		super(message);
		this.name = 'ManifestValidationError';
	}
}

export function parseManifest(raw: unknown): PoliPageManifest {
	const result = manifestSchema.safeParse(raw);
	if (result.success) {
		return result.data;
	}
	const issues: ManifestValidationIssue[] = result.error.issues.map((issue) => ({
		path: formatPath(issue.path),
		message: issue.message,
	}));
	const summary = issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ');
	throw new ManifestValidationError(`Invalid poli-page.json — ${summary}`, issues);
}

/** `parseManifest` of `raw` without its `cloud` block, for a caller that drops it. */
export function parseManifestWithoutCloud(raw: unknown): PoliPageManifest {
	if (typeof raw !== 'object' || raw === null) return parseManifest(raw);
	const { cloud: _dropped, ...rest } = raw as Record<string, unknown>;
	return parseManifest(rest);
}

function formatPath(path: ReadonlyArray<PropertyKey>): string {
	let out = '';
	for (const segment of path) {
		if (typeof segment === 'number') {
			out += `[${segment}]`;
		} else {
			out += out === '' ? String(segment) : `.${String(segment)}`;
		}
	}
	return out;
}
