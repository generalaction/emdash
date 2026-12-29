import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src/core/index.ts',
    manifest: 'src/themes/registry.ts',
    densities: 'src/densities/registry.ts',
    'shiki-themes': 'src/__generated__/shiki-themes.gen.ts',
  },
  // rolldown 1.1.0 (locked via tsdown 0.22.2) defaults lazyBarrel to on, which can drop entry
  // barrel re-exports depending on load order. Fixed in rolldown 1.1.1; default off in 1.1.4.
  inputOptions: { experimental: { lazyBarrel: false } },
  format: ['esm'],
  dts: true,
  deps: {
    neverBundle: ['colorjs.io'],
  },
  sourcemap: true,
  clean: true,
});
