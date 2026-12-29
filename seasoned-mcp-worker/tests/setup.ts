import { webcrypto } from 'node:crypto';

// Workers (and Node 20+) expose Web Crypto as a global; Node 18, which CI
// still runs, does not. The worker and the MCP SDK both rely on it.
if (!globalThis.crypto) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}
