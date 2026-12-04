import { createHash } from 'node:crypto';

// This file mirrors the Poli Page API's own canonical form: the API records
// the hash of a render's `data` with the same code, and both run the same
// vectors (tests/fixtures/data-hash-vectors.json). Change one, change both.

/**
 * The RFC 8785 (JCS) canonical form of a JSON value as `JSON.parse` read it:
 * object keys sorted by UTF-16 code unit, arrays in order, no whitespace, and
 * every primitive as ECMAScript serializes it, which is what RFC 8785
 * prescribes for numbers and strings.
 *
 * Throws a `TypeError` for a value JSON cannot hold (`undefined`, a function,
 * a bigint, a non-finite number) or a string that is not well-formed Unicode:
 * silently dropping or replacing it would give two different inputs one hash.
 */
export function canonicalJson(value: unknown): string {
	// Walked with an explicit stack, not by recursion: `JSON.parse` reads data
	// nested far deeper than the call stack goes.
	const out: string[] = [];
	const pending: Step[] = [{ value }];
	for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
		if ('text' in step) {
			out.push(step.text);
			continue;
		}
		const current = step.value;
		if (current === null || typeof current === 'boolean') {
			out.push(JSON.stringify(current));
		} else if (typeof current === 'number') {
			if (!Number.isFinite(current)) {
				throw new TypeError('A non-finite number has no canonical JSON');
			}
			out.push(JSON.stringify(current));
		} else if (typeof current === 'string') {
			out.push(canonicalString(current));
		} else if (Array.isArray(current)) {
			out.push('[');
			pending.push({ text: ']' });
			// Pushed last to first, so the elements come off the stack in order.
			for (let i = current.length - 1; i >= 0; i--) {
				pending.push({ value: current[i] });
				if (i > 0) pending.push({ text: ',' });
			}
		} else if (typeof current === 'object') {
			out.push('{');
			pending.push({ text: '}' });
			// Own enumerable keys only; the default sort compares UTF-16 code units.
			const keys = Object.keys(current).sort();
			for (let i = keys.length - 1; i >= 0; i--) {
				pending.push({ value: (current as Record<string, unknown>)[keys[i]] });
				pending.push({ text: `${i > 0 ? ',' : ''}${canonicalString(keys[i])}:` });
			}
		} else {
			throw new TypeError(`A ${typeof current} has no canonical JSON`);
		}
	}
	return out.join('');
}

/** What is left to write: a value still to serialize, or text already final. */
type Step = { value: unknown } | { text: string };

/** A high surrogate with no low one after it, or a low one with no high one before it. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function canonicalString(value: string): string {
	if (LONE_SURROGATE.test(value)) {
		throw new TypeError('A string with a lone surrogate has no canonical JSON');
	}
	return JSON.stringify(value);
}

/** SHA-256 (lowercase hex) of the UTF-8 bytes of `data` in canonical form. */
export function dataSha256(data: unknown): string {
	return createHash('sha256').update(canonicalJson(data), 'utf8').digest('hex');
}
