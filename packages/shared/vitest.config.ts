import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: [resolve(import.meta.dirname, '../../tooling/vitest/setup-fast-check.mjs')],
  },
});
