import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * auth-worker and auth-worker-production are separate Cloudflare scripts, each
 * with its own Workers Builds project. MCP needs auth-worker-production, which
 * holds the MCP_INTERNAL_TOKEN that minting agent tokens requires.
 */
const read = (path: string) => readFileSync(resolve(__dirname, '../..', path), 'utf8');

function authWorkerBindings(toml: string): string[] {
  return [...toml.matchAll(/binding\s*=\s*"AUTH_WORKER"\s*,\s*service\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
}

describe('wrangler AUTH_WORKER binding', () => {
  it('binds only scripts that auth-worker/wrangler.toml deploys', () => {
    const names = [...read('auth-worker/wrangler.toml').matchAll(/^\s*name\s*=\s*"(auth-worker[^"]*)"/gm)].map((m) => m[1]);
    const bindings = [
      ...authWorkerBindings(read('seasoned-mcp-worker/wrangler.toml')),
      ...authWorkerBindings(read('recipe-save-worker/wrangler.toml')),
    ];
    expect(bindings.length).toBeGreaterThan(0);
    for (const service of bindings) expect(names).toContain(service);
  });

  it('points live MCP at auth-worker-production', () => {
    // Top level, preview, staging, production
    expect(authWorkerBindings(read('seasoned-mcp-worker/wrangler.toml'))).toEqual([
      'auth-worker-production', 'auth-worker-preview', 'auth-worker-staging', 'auth-worker-production',
    ]);
  });

  it('points live recipe-save at the same issuer MCP uses to mint agent tokens', () => {
    // Top level, preview, staging, production — live slots must match MCP.
    expect(authWorkerBindings(read('recipe-save-worker/wrangler.toml'))).toEqual([
      'auth-worker-production', 'auth-worker-preview', 'auth-worker-staging', 'auth-worker-production',
    ]);
  });
});
