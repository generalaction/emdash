import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    scheduling: 'src/scheduling/index.ts',
    concurrency: 'src/concurrency/index.ts',
    requests: 'src/requests/index.ts',
    util: 'src/util/index.ts',
    testing: 'src/testing/index.ts',
    config: 'src/config/index.ts',
    logger: 'src/logger/index.ts',
    'logger-node': 'src/logger/node/index.ts',
    markdown: 'src/markdown/index.ts',
    perf: 'src/perf/index.ts',
    'perf-node': 'src/perf/node/index.ts',
    plugins: 'src/plugins/index.ts',
  },
  // rolldown 1.1.0 (locked via tsdown 0.22.2) defaults lazyBarrel to on, which can drop entry
  // barrel re-exports depending on load order. Fixed in rolldown 1.1.1; default off in 1.1.4.
  inputOptions: { experimental: { lazyBarrel: false } },
  format: ['esm'],
  dts: true,
  deps: {
    neverBundle: ['pino', 'fast-redact', 'zod'],
  },
  sourcemap: true,
  clean: true,
});
