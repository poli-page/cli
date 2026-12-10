#!/usr/bin/env node

import { createProgram } from './program.js';
import { keychainUnresponsive } from './keychain.js';

const program = createProgram();
await program.parseAsync();

// A keychain call given up on (a locked store waiting on an unlock prompt)
// still holds the event loop: the command is done, so the process exits
// once its output is written, with the exit code the command set.
if (keychainUnresponsive()) {
	process.stdout.write('', () => process.stderr.write('', () => process.exit()));
}
