import { defineConfig } from 'tsdown';
import type { UserConfig } from 'tsdown';
import { adapterAssets } from './src/agents/adapter-manifest.ts';
import { resolveAdapterSource } from './src/agents/helpers/adapter-assets.ts';

// rolldown 1.1.0 (locked via tsdown 0.22.2) defaults lazyBarrel to on, which can drop entry
// barrel re-exports depending on load order. Fixed in rolldown 1.1.1; default off in 1.1.4.
const inputOptions = { experimental: { lazyBarrel: false } } satisfies UserConfig['inputOptions'];

const mainConfig = {
  entry: {
    agents: 'src/agents/registry.ts',
    'agents/adapter-manifest': 'src/agents/adapter-manifest.ts',
    'agents/helpers/adapter-assets': 'src/agents/helpers/adapter-assets.ts',
    'agents/helpers/adapter-validation': 'src/agents/helpers/adapter-validation.ts',
    'agents/types': 'src/agents/types.ts',
    integrations: 'src/integrations/index.ts',
    'integrations/github': 'src/integrations/impl/github/types.ts',
    issues: 'src/issues/index.ts',
    'pull-requests': 'src/pull-requests/index.ts',
    'pull-requests/github': 'src/pull-requests/impl/github/client.ts',
    'pull-requests/schemas': 'src/pull-requests/schemas.ts',
    'pull-requests/types': 'src/pull-requests/types.ts',
    repository: 'src/repository/index.ts',
  },
  inputOptions,
  format: ['esm'],
  dts: true,
  deps: {
    // Patterns, so subpath imports such as `rolldown/parseAst` stay external too.
    neverBundle: ['zod', 'smol-toml', /^rolldown(?:\/|$)/, '@emdash/core', '@emdash/shared'],
  },
  sourcemap: true,
  clean: true,
} satisfies UserConfig;

const adapterConfigs: UserConfig[] = adapterAssets.map((asset) => ({
  entry: {
    [`adapters/${asset.name}`]: resolveAdapterSource(asset, import.meta.url),
  },
  inputOptions,
  format: [asset.format],
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    alwaysBundle: [/.*/],
    neverBundle: [...(asset.external ?? [])],
    onlyBundle: false,
  },
}));

export default defineConfig([mainConfig, ...adapterConfigs]);
