import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Workers Builds deploys the top-level auth-worker script (GitHub check
 * "Workers Builds: auth-worker"). MCP must bind that script for agent-token
 * minting. Binding auth-worker-production instead left production MCP on a
 * stale script that dropped profile:read while Builds kept succeeding.
 */
function topLevelAuthWorkerName(toml: string): string {
  const match = toml.match(/^\s*name\s*=\s*"([^"]+)"/m);
  if (!match) throw new Error('auth-worker wrangler.toml is missing a top-level name');
  return match[1];
}

function authWorkerBindings(toml: string): string[] {
  const bindings: string[] = [];
  const re = /binding\s*=\s*"AUTH_WORKER"\s*,\s*service\s*=\s*"([^"]+)"/g;
  for (const match of toml.matchAll(re)) bindings.push(match[1]);
  return bindings;
}

describe('wrangler AUTH_WORKER binding', () => {
  it('points live MCP and recipe-save at the Workers Builds auth-worker script', () => {
    const root = resolve(__dirname, '../..');
    const authName = topLevelAuthWorkerName(readFileSync(resolve(root, 'auth-worker/wrangler.toml'), 'utf8'));
    expect(authName).toBe('auth-worker');

    const mcpBindings = authWorkerBindings(readFileSync(resolve(root, 'seasoned-mcp-worker/wrangler.toml'), 'utf8'));
    expect(mcpBindings.length).toBeGreaterThan(0);
    expect(mcpBindings.every((service) => service === authName || service.startsWith('auth-worker-'))).toBe(true);
    expect(mcpBindings.filter((service) => service === 'auth-worker-production')).toEqual([]);
    expect(mcpBindings).toContain(authName);

    const saveBindings = authWorkerBindings(readFileSync(resolve(root, 'recipe-save-worker/wrangler.toml'), 'utf8'));
    expect(saveBindings).toContain(authName);
    expect(saveBindings.filter((service) => service === 'auth-worker-production')).toEqual([]);
  });
});
