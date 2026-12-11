import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { thresholdsFor } from '../scripts/coverage-thresholds.mjs';

const cfWorkersShim = fileURLToPath(new URL('./tests/cloudflare-workers-shim.ts', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      'cloudflare:workers': cfWorkersShim,
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['./tests/setup.ts'],
    server: {
      deps: {
        inline: ['@cloudflare/workers-oauth-provider'],
      },
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'json-summary', 'lcov'],
      include: ['src/**/*.ts'],
      // Minimums come from .github/coverage-thresholds.json so local runs and
      // the pull request coverage gate enforce the same numbers.
      thresholds: thresholdsFor('seasoned-mcp-worker'),
    },
  },
});
