import { defineConfig } from 'tsdown';
import { workspaceWorkerBuildInputs } from './src/gateway/worker-manifest.js';

const isReleaseBuild = process.env.EMDASH_WS_RELEASE === '1';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    ...workspaceWorkerBuildInputs(),
  },
  // rolldown 1.1.0 (locked via tsdown 0.22.2) defaults lazyBarrel to on, which can drop entry
  // barrel re-exports depending on load order. Fixed in rolldown 1.1.1; default off in 1.1.4.
  inputOptions: { experimental: { lazyBarrel: false } },
  format: ['esm'],
  outputOptions: {
    codeSplitting: true,
  },
  dts: false,
  sourcemap: true,
  clean: true,
  ...(isReleaseBuild ? { define: { 'process.env.NODE_ENV': '"production"' } } : {}),
  deps: {
    alwaysBundle: [/.*/],
    neverBundle: ['node-pty', 'better-sqlite3', '@parcel/watcher'],
    onlyBundle: false,
  },
});
