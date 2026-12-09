import { defineConfig } from 'vitest/config';

// Contract tests run the MCP tools against the real user-management-worker,
// so they need that package's dependencies installed too.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['contract/**/*.test.ts'],
    setupFiles: ['./tests/setup.ts'],
  },
});
