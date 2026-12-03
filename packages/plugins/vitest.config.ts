import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['**/*.test.ts'],
    setupFiles: [resolve(import.meta.dirname, '../../tooling/vitest/setup-fast-check.mjs')],
  },
});
