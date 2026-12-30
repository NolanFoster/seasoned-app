import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');

function authWorkerBindings(toml) {
  return [...toml.matchAll(/binding\s*=\s*"AUTH_WORKER"\s*,\s*service\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
}

describe('wrangler AUTH_WORKER binding', () => {
  it('points live recipe-save at the same issuer MCP uses to mint agent tokens', () => {
    const names = [...read('auth-worker/wrangler.toml').matchAll(/^\s*name\s*=\s*"(auth-worker[^"]*)"/gm)].map((m) => m[1]);
    const recipeSave = authWorkerBindings(read('recipe-save-worker/wrangler.toml'));
    const mcp = authWorkerBindings(read('seasoned-mcp-worker/wrangler.toml'));

    // Top level, preview, staging, production
    expect(recipeSave).toEqual([
      'auth-worker-production', 'auth-worker-preview', 'auth-worker-staging', 'auth-worker-production',
    ]);
    expect(recipeSave[0]).toBe(mcp[0]);
    expect(recipeSave[3]).toBe(mcp[3]);
    for (const service of recipeSave) expect(names).toContain(service);
  });
});
