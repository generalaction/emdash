import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';
import { startLspFixture, stopLspFixture } from './tooling/vitest/lsp-browser-commands';

const alias = {
  '@': resolve(__dirname, 'src'),
  '@core': resolve(__dirname, 'src/core'),
  '@root': resolve(__dirname, '.'),
  '@renderer': resolve(__dirname, 'src/renderer'),
  '@main': resolve(__dirname, 'src/main'),
  '@tooling': resolve(__dirname, 'tooling'),
};

// CI omits the browser projects unless EMDASH_TEST_BROWSER_IN_CI opts in; the dedicated
// browser-tests workflow sets it after provisioning Playwright. EMDASH_TEST_SKIP_BROWSER always
// omits them, which is the escape hatch for local runs.
const skipBrowserProjects = Boolean(
  process.env.EMDASH_TEST_SKIP_BROWSER || (process.env.CI && !process.env.EMDASH_TEST_BROWSER_IN_CI)
);

// Node-environment Vitest projects run without Electron. Redirect better-sqlite3 to
// the isolated system-Node build and make Electron unavailable unless a test injects it.
// The root native dependencies stay Electron-compiled for app development.
const systemNodeAlias = {
  ...alias,
  'better-sqlite3': resolve(__dirname, 'tooling/node-deps/node_modules/better-sqlite3'),
  electron: resolve(__dirname, 'tooling/vitest/electron-system-node.ts'),
};

// Node-environment tests get a throwaway home directory before the app config is loaded, so
// they never touch the developer's git config or other per-user state. The `scripts` project
// drives the checkout's real pnpm/Nx toolchain and keeps the developer's home.
const nodeSetupFiles = [
  resolve(__dirname, '../../tooling/vitest/setup-isolated-home.mjs'),
  resolve(__dirname, 'tooling/vitest/setup-app-config.ts'),
  resolve(__dirname, '../../tooling/vitest/setup-fast-check.mjs'),
];

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        // All existing tests that run in a Node.js environment.
        // Migration tests are excluded — run them via `pnpm run test:migrations`.
        // DB integration tests (*.db.test.ts) are excluded — run under the main-db project.
        // Uses systemNodeAlias so native dependencies resolve to their system-Node
        // test implementations without requiring an installed Electron runtime.
        extends: true,
        resolve: { alias: systemNodeAlias },
        test: {
          name: 'node',
          environment: 'node',
          setupFiles: nodeSetupFiles,
          include: ['src/**/*.test.ts'],
          exclude: [
            '**/_*/**',
            '**/*.db.test.ts',
            '**/*.browser.test.ts',
            'src/renderer/tests/browser/**',
            'src/main/db/tests/migrations/**',
            'src/main/db/legacy-port/**/*.test.ts',
            'src/main/bootstrap/**/*.db.test.ts',
            'src/main/core/**/*.db.test.ts',
          ],
        },
      },
      {
        // Main-process integration tests that need a real SQLite connection.
        // Uses systemNodeAlias so native dependencies resolve to their system-Node
        // test implementations without requiring an installed Electron runtime.
        extends: true,
        resolve: { alias: systemNodeAlias },
        test: {
          name: 'main-db',
          environment: 'node',
          setupFiles: nodeSetupFiles,
          include: [
            'src/core/features/**/*.db.test.ts',
            'src/core/services/**/*.db.test.ts',
            'src/main/bootstrap/**/*.db.test.ts',
            'src/main/core/**/*.db.test.ts',
            'src/main/db/legacy-port/**/*.test.ts',
            'src/main/host/**/*.db.test.ts',
            'src/services/**/*.db.test.ts',
          ],
        },
      },
      {
        // Fixture generator — run explicitly via `pnpm run db:fixtures`.
        extends: true,
        resolve: { alias: systemNodeAlias },
        test: {
          name: 'fixtures',
          environment: 'node',
          setupFiles: nodeSetupFiles,
          include: ['tooling/generate-fixtures.ts'],
        },
      },
      {
        // Migration tests — run explicitly via `pnpm run test:migrations`.
        extends: true,
        resolve: { alias: systemNodeAlias },
        test: {
          name: 'migrations',
          environment: 'node',
          setupFiles: nodeSetupFiles,
          include: ['src/main/db/tests/migrations/**/*.test.ts'],
        },
      },
      {
        // Release script unit tests (artifacts, version helpers).
        extends: true,
        resolve: { alias: systemNodeAlias },
        test: {
          name: 'scripts',
          environment: 'node',
          setupFiles: [resolve(__dirname, '../../tooling/vitest/setup-fast-check.mjs')],
          include: ['scripts/**/*.test.ts'],
        },
      },
      ...(skipBrowserProjects
        ? []
        : [
            {
              // Renderer tests that need a real browser environment (real CSS
              // layout, ResizeObserver, requestAnimationFrame, WebGL), plus
              // slice-isolation tests colocated with core slices as
              // *.browser.test.{ts,tsx}.
              extends: true as const,
              plugins: [tailwindcss()],
              // Prebundle before mounting query-backed React forms. A late JSX
              // optimization reload can otherwise split their provider contexts.
              optimizeDeps: {
                include: ['react/jsx-dev-runtime', '@tanstack/react-query'],
              },
              test: {
                name: 'browser',
                browser: {
                  enabled: true,
                  provider: playwright(),
                  headless: true,
                  commands: { startLspFixture, stopLspFixture },
                  instances: [{ browser: 'chromium' }],
                },
                include: [
                  'src/renderer/tests/browser/**/*.test.{ts,tsx}',
                  'src/core/**/*.browser.test.{ts,tsx}',
                ],
              },
            },
          ]),
    ],
  },
});
