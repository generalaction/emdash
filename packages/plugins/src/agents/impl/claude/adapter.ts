import { defineAdapterAsset } from '../../helpers/adapter-assets';

export const claudeAdapter = defineAdapterAsset({
  name: 'claude-acp',
  package: '@agentclientprotocol/claude-agent-acp',
  entry: 'dist/index.js',
  format: 'esm',
});
