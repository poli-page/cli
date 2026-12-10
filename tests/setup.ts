import { beforeEach, vi } from 'vitest';
import { fakeKeyring, FakeAsyncEntry } from './helpers/fake-keyring.js';
import { resetKeychainUnresponsive } from '../src/keychain.js';

// No test may touch the developer's (or the CI runner's) OS keychain.
vi.mock('@napi-rs/keyring', () => ({ AsyncEntry: FakeAsyncEntry }));

beforeEach(() => {
	fakeKeyring.reset();
	resetKeychainUnresponsive();
});
