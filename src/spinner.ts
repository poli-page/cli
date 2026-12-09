import type { Ora } from 'ora';

/**
 * Starts an ora spinner that leaves the terminal in cooked mode, so Ctrl+C
 * stays a real SIGINT.
 *
 * ora's default `discardStdin: true` puts the TTY in raw mode and relays
 * Ctrl+C only from a stdin `data` listener that it adds with
 * `prependListener`. That never starts the stream flowing, so the
 * keystroke is never read: `poli login` could not be interrupted (#95).
 * Every spinner of the CLI goes through this helper.
 */
export async function startSpinner(text: string): Promise<Ora> {
	const { default: ora } = await import('ora');
	return ora({ text, discardStdin: false }).start();
}
