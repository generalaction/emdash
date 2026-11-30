import { defineAdapterAsset } from '../../helpers/adapter-assets';

export const codexAdapter = defineAdapterAsset({
  name: 'codex-acp',
  package: '@agentclientprotocol/codex-acp',
  entry: 'dist/index.js',
  format: 'cjs',
  external: ['@openai/codex'],
});
