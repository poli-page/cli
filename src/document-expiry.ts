import type { DocumentDescriptor } from './api-client.js';
import { DocumentGoneError } from './api-client.js';

/** Under this, `poli render` and `poli documents get` warn that the document is about to go (cli-spec §5, Expiry). */
const WARNING_WINDOW_MS = 5 * 60 * 1000;

type ChalkFn = (s: string) => string;
export type ChalkLike = Record<
	'green' | 'cyan' | 'yellow' | 'red' | 'gray' | 'bold' | 'dim',
	ChalkFn
>;

/** A date in local time, the way `Created:` prints it. */
export function localDate(iso: string): string {
	return new Date(iso).toLocaleString();
}

/**
 * The `Storage:` value: `ephemeral, deleted after <date>` or `permanent`.
 * `null` when the API did not send `storage` (an API older than document
 * expiry): saying `permanent` then could be wrong.
 */
export function storageLabel(
	doc: Pick<DocumentDescriptor, 'storage' | 'deleteAfter'>
): string | null {
	if (doc.storage === 'permanent') return 'permanent';
	if (doc.storage === 'ephemeral' && doc.deleteAfter) {
		return `ephemeral, deleted after ${localDate(doc.deleteAfter)}`;
	}
	return null;
}

/** The stderr warning when `deleteAfter` is less than 5 minutes away and not passed; `null` otherwise. */
export function expiryWarning(
	doc: Pick<DocumentDescriptor, 'deleteAfter'>,
	now: number = Date.now()
): string | null {
	if (!doc.deleteAfter) return null;
	const left = Date.parse(doc.deleteAfter) - now;
	if (!(left > 0 && left < WARNING_WINDOW_MS)) return null;
	const minutes = Math.ceil(left / 60_000);
	return `⚠ This document is deleted in ${minutes} minute${minutes === 1 ? '' : 's'} (${localDate(doc.deleteAfter)}); download it now.`;
}

/** The `⚠` line on stderr when the document is deleted in less than 5 minutes (stdout stays the summary or the JSON). */
export function printExpiryWarning(
	doc: Pick<DocumentDescriptor, 'deleteAfter'>,
	chalk: ChalkLike
): void {
	const warning = expiryWarning(doc);
	if (warning) console.error(chalk.yellow(warning));
}

/**
 * The message for `410 DOCUMENT_GONE`. `reason: 'logical_only'` is a permanent
 * document deleted in Poli Page whose files stay in the customer's own bucket
 * (api-spec §4.1). Otherwise expired or deleted, the API answers the same. The date is added only when the error carries a `deleteAfter`
 * that has passed.
 */
export function goneMessage(id: string, err: DocumentGoneError, now: number = Date.now()): string {
	const { deleteAfter, reason } = (err.body ?? {}) as { deleteAfter?: unknown; reason?: unknown };
	if (reason === 'logical_only') {
		return `Document ${id} was deleted from Poli Page; its files are still in your own storage.`;
	}
	if (typeof deleteAfter === 'string' && Date.parse(deleteAfter) <= now) {
		return `Document ${id} expired on ${localDate(deleteAfter)}.`;
	}
	return `Document ${id} expired or was deleted.`;
}

/** `err.message`, or the gone message when `err` is a `410 DOCUMENT_GONE` for document `id`. */
export function documentErrorMessage(id: string, err: unknown, fallback: string): string {
	if (err instanceof DocumentGoneError) return goneMessage(id, err);
	return err instanceof Error ? err.message : fallback;
}
