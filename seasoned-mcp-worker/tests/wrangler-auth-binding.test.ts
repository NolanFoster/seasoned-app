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
});

describe('wrangler RECIPE_VIEW_BASE_URL', () => {
  it('sets a share base for every environment and keeps preview/staging off production', () => {
    const toml = read('seasoned-mcp-worker/wrangler.toml');
    const section = (name: string) => {
      const match = toml.match(new RegExp(`\\[env\\.${name}\\]([\\s\\S]*?)(?=\\n\\[env\\.|$)`));
      expect(match, `missing [env.${name}]`).toBeTruthy();
      return match![1];
    };
    expect(toml).toMatch(/^RECIPE_VIEW_BASE_URL\s*=\s*"https:\/\/recipe\.seasonedapp\.com"$/m);
    expect(section('preview')).toContain('RECIPE_VIEW_BASE_URL = "https://preview-recipe-view-worker.nolanfoster.workers.dev"');
    expect(section('staging')).toContain('RECIPE_VIEW_BASE_URL = "https://staging-recipe-view-worker.nolanfoster.workers.dev"');
    expect(section('production')).toContain('RECIPE_VIEW_BASE_URL = "https://recipe.seasonedapp.com"');
    expect(section('preview')).not.toContain('recipe.seasonedapp.com');
    expect(section('staging')).not.toContain('recipe.seasonedapp.com');
  });
});
