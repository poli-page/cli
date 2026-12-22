import { describe, it, expect } from 'vitest';
import { DocumentGoneError, DocumentNotFoundError } from '../src/api-client.js';
import {
	documentErrorMessage,
	expiryWarning,
	goneMessage,
	localDate,
	storageLabel,
} from '../src/document-expiry.js';

const NOW = Date.parse('2026-04-22T14:30:00.000Z');
const at = (msFromNow: number) => new Date(NOW + msFromNow).toISOString();

function goneError(body?: unknown): DocumentGoneError {
	const error = new DocumentGoneError('Document is gone');
	error.body = body;
	return error;
}

describe('storageLabel', () => {
	it('says when an ephemeral document is deleted, in local time', () => {
		const deleteAfter = '2026-04-22T14:32:18.000Z';
		expect(storageLabel({ storage: 'ephemeral', deleteAfter })).toBe(
			`ephemeral, deleted after ${localDate(deleteAfter)}`
		);
	});

	it('says permanent, with no date', () => {
		expect(storageLabel({ storage: 'permanent', deleteAfter: null })).toBe('permanent');
	});

	it('says nothing when the API sent no storage', () => {
		expect(storageLabel({})).toBeNull();
	});
});

describe('expiryWarning', () => {
	it('warns when the document is deleted in less than 5 minutes', () => {
		const deleteAfter = at(2 * 60_000 + 30_000);
		expect(expiryWarning({ deleteAfter }, NOW)).toBe(
			`⚠ This document is deleted in 3 minutes (${localDate(deleteAfter)}); download it now.`
		);
	});

	it('says "1 minute" in the last minute', () => {
		expect(expiryWarning({ deleteAfter: at(20_000) }, NOW)).toMatch(/deleted in 1 minute \(/);
	});

	it.each([
		['exactly 5 minutes away', at(5 * 60_000)],
		['further away', at(60 * 60_000)],
		['already passed', at(-1)],
		['now', at(0)],
		['a permanent document', null],
		['an API without deleteAfter', undefined],
	])('stays silent when deleteAfter is %s', (_case, deleteAfter) => {
		expect(expiryWarning({ deleteAfter }, NOW)).toBeNull();
	});
});

describe('goneMessage', () => {
	it('says expired or deleted when the error carries no date', () => {
		expect(goneMessage('doc_abc123', goneError({ error: 'DOCUMENT_GONE' }), NOW)).toBe(
			'Document doc_abc123 expired or was deleted.'
		);
		expect(goneMessage('doc_abc123', goneError(), NOW)).toBe(
			'Document doc_abc123 expired or was deleted.'
		);
	});

	it('names the date when the error carries a deleteAfter that has passed', () => {
		const deleteAfter = at(-60_000);
		expect(goneMessage('doc_abc123', goneError({ deleteAfter }), NOW)).toBe(
			`Document doc_abc123 expired on ${localDate(deleteAfter)}.`
		);
	});

	it('says the files are still in your storage for a logical deletion', () => {
		expect(goneMessage('doc_abc123', goneError({ reason: 'logical_only' }), NOW)).toBe(
			'Document doc_abc123 was deleted from Poli Page; its files are still in your own storage.'
		);
	});

	it('keeps the plain message for a document deleted before its deleteAfter', () => {
		expect(goneMessage('doc_abc123', goneError({ deleteAfter: at(60_000) }), NOW)).toBe(
			'Document doc_abc123 expired or was deleted.'
		);
	});
});

describe('documentErrorMessage', () => {
	it('uses the gone message for a 410 and the error message otherwise', () => {
		expect(documentErrorMessage('doc_1', goneError(), 'failed')).toBe(
			'Document doc_1 expired or was deleted.'
		);
		expect(
			documentErrorMessage('doc_1', new DocumentNotFoundError('Not found'), 'failed')
		).toBe('Not found');
		expect(documentErrorMessage('doc_1', 'boom', 'failed')).toBe('failed');
	});
});
