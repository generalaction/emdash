import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pluginRegistry } from '../registry';

const spawnCtx = {
  cwd: '/home/user/worktrees/task-1',
  env: {},
  cli: '/usr/local/bin/agent',
};

const nativeAcpProviders: Array<{
  id: string;
  cli?: string;
  args: string[];
  command?: string;
  env?: Record<string, string>;
}> = [
  {
    id: 'auggie',
    args: ['--acp'],
    env: { AUGMENT_DISABLE_AUTO_UPDATE: '1' },
  },
  { id: 'bob', args: ['acp'] },
  { id: 'cline', args: ['--acp'] },
  { id: 'codebuddy', args: ['--acp'] },
  { id: 'copilot', args: ['--acp'] },
  { id: 'cursor', args: ['acp'] },
  { id: 'devin', args: ['acp'] },
  {
    id: 'droid',
    args: ['exec', '--output-format', 'acp-daemon'],
    env: {
      DROID_DISABLE_AUTO_UPDATE: 'true',
      FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false',
    },
  },
  { id: 'goose', args: ['acp'] },
  { id: 'grok', args: ['agent', 'stdio'] },
  { id: 'hermes', args: ['acp'] },
  { id: 'jcode', args: ['acp'] },
  { id: 'junie', args: ['--acp=true'] },
  { id: 'kilocode', args: ['acp'] },
  { id: 'kimi', args: ['acp'] },
  { id: 'kiro', args: ['acp'] },
  { id: 'mimocode', args: ['acp'] },
  { id: 'oh-my-pi', args: ['acp'] },
  { id: 'prime-agent', args: ['--mode', 'acp'] },
  {
    id: 'mistral',
    cli: '/usr/local/bin/vibe',
    // The adapter joins with the host separator, so Windows yields backslashes.
    command: join('/usr/local/bin', 'vibe-acp'),
    args: [],
  },
  {
    id: 'mistral',
    cli: 'vibe.cmd',
    command: 'vibe-acp.cmd',
    args: [],
  },
  { id: 'qoder', args: ['--acp'] },
  { id: 'qwen', args: ['--acp', '--experimental-skills'] },
  { id: 'rovo', args: ['acp'] },
];

describe('native ACP provider behaviors', () => {
  it.each(nativeAcpProviders)('$id declares ACP support', ({ id }) => {
    const provider = pluginRegistry.get(id);

    expect(provider).toBeDefined();
    expect(provider!.capabilities.acp.kind).toBe('supported');
    expect(provider!.behavior.acp).toBeDefined();
  });

  it.each(nativeAcpProviders)('$id starts the documented native ACP command', (entry) => {
    const provider = pluginRegistry.get(entry.id)!;
    const cli = entry.cli ?? spawnCtx.cli;
    const spawn = provider.behavior.acp!.buildSpawn({ ...spawnCtx, cli });

    expect(spawn.command).toBe(entry.command ?? cli);
    expect(spawn.args).toEqual(entry.args);

    if (entry.env) {
      expect(spawn.env).toEqual(entry.env);
    }
  });
});
