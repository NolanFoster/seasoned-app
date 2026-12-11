import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const cfWorkersShim = fileURLToPath(new URL('./tests/cloudflare-workers-shim.ts', import.meta.url));

// Contract tests run the MCP tools against the real user-management-worker,
// so they need that package's dependencies installed too.
export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:workers': cfWorkersShim,
    },
  },
  test: {
    environment: 'node',
    include: ['contract/**/*.test.ts'],
    setupFiles: ['./tests/setup.ts'],
    server: {
      deps: {
        inline: ['@cloudflare/workers-oauth-provider'],
      },
    },
  },
});
