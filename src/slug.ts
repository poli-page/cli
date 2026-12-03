/**
 * The slug the API derives from a project or template name: the name in
 * NFKD with its combining marks dropped (`Société` → `societe`), then
 * lowercase letters and digits, every run of anything else as one `-`, no
 * `-` at either end.
 */
export function toKebabCase(name: string): string {
	return name
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}
