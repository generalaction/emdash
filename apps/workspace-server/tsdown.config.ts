import { defineConfig } from 'tsdown';
import { workspaceWorkerBuildInputs } from './src/gateway/worker-manifest.js';

const isReleaseBuild = process.env.EMDASH_WS_RELEASE === '1';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    ...workspaceWorkerBuildInputs(),
  },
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
