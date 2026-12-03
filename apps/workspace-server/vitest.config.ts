import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: [
      resolve(__dirname, '../../tooling/vitest/setup-isolated-home.mjs'),
      resolve(__dirname, '../../tooling/vitest/setup-fast-check.mjs'),
    ],
    include: ['**/*.test.ts'],
  },
});
