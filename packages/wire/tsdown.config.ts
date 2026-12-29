import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    rpc: 'src/rpc/index.ts',
    live: 'src/live/index.ts',
    state: 'src/state/index.ts',
    mobx: 'src/live/mobx/index.ts',
    testing: 'src/testing/index.ts',
    worker: 'src/worker/index.ts',
    'worker-node': 'src/worker/node/index.ts',
  },
  // rolldown 1.1.0 (locked via tsdown 0.22.2) defaults lazyBarrel to on, which can drop entry
  // barrel re-exports depending on load order. Fixed in rolldown 1.1.1; default off in 1.1.4.
  inputOptions: { experimental: { lazyBarrel: false } },
  format: ['esm'],
  dts: true,
  deps: {
    neverBundle: ['@emdash/shared', 'immer', 'mobx', 'zod'],
  },
  sourcemap: true,
  clean: true,
});
