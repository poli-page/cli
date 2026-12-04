import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalJson, dataSha256 } from '../../src/integrity/canonical-json.js';

interface Vector {
	name: string;
	json: string;
	canonical: string;
	sha256: string;
}

// A byte-for-byte copy of the vectors the API's own tests run.
const vectors = JSON.parse(
	readFileSync(new URL('../fixtures/data-hash-vectors.json', import.meta.url), 'utf8')
) as Vector[];

describe('canonicalJson', () => {
	it('has the vectors to check', () => {
		expect(vectors.length).toBeGreaterThanOrEqual(13);
	});

	for (const v of vectors) {
		it(`canonicalizes: ${v.name}`, () => {
			const parsed: unknown = JSON.parse(v.json);
			expect(canonicalJson(parsed)).toBe(v.canonical);
			expect(dataSha256(parsed)).toBe(v.sha256);
		});
	}

	it('gives the same hash to the same data whatever the key order', () => {
		expect(dataSha256({ a: 2, b: 1 })).toBe(dataSha256({ b: 1, a: 2 }));
	});

	it('refuses a string that is not well-formed Unicode', () => {
		expect(() => canonicalJson({ a: '\ud800' })).toThrow(TypeError);
		expect(() => canonicalJson({ a: 'x\udc00' })).toThrow(TypeError);
		expect(() => canonicalJson({ '\ud800x': 1 })).toThrow(TypeError);
		expect(canonicalJson('😀')).toBe('"😀"');
	});

	it('refuses what JSON cannot hold, at any depth', () => {
		expect(() => canonicalJson({ a: undefined })).toThrow(TypeError);
		expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
		expect(() => canonicalJson([1, [10n]])).toThrow(TypeError);
	});

	it('canonicalizes data nested as deep as JSON.parse reads it', () => {
		const depth = 200_000;
		const arrays = '['.repeat(depth) + ']'.repeat(depth);
		expect(canonicalJson(JSON.parse(arrays))).toBe(arrays);

		const objects = '{"b":1,"a":'.repeat(depth) + 'null' + '}'.repeat(depth);
		const sorted = '{"a":'.repeat(depth) + 'null' + ',"b":1}'.repeat(depth);
		expect(canonicalJson(JSON.parse(objects))).toBe(sorted);
	});

	it('ignores inherited properties', () => {
		const data = Object.create({ inherited: 1 }) as Record<string, unknown>;
		data.own = 2;
		expect(canonicalJson(data)).toBe('{"own":2}');
	});
});
