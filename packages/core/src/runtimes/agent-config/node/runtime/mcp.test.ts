import { err, ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { noopLogger } from '@emdash/shared/logger';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import type { McpServer } from '#primitives/mcp/api';
import type { PluginFs } from '#primitives/plugin-fs/api';
import type { CLIAgentPluginProvider } from '#services/agent-plugins/api/plugins';
import { AgentPluginHost, createPluginRegistry } from '#services/agent-plugins/api/plugins';
import { passthroughMcpAdapter } from '#services/agent-plugins/api/plugins/helpers/mcp';
import { createAgentConfigMcpModel } from '../state/live-models';
import { AgentMcpConfigManager } from './mcp';
import type { AgentConfigRuntimeDeps } from './types';

const IDS = ['alpha', 'beta', 'gamma'] as const;
type ProviderId = (typeof IDS)[number];

const MALFORMED = '{"theme":"dark","mcpServers":["keep-me"]}';
const other = { command: 'other' };
const docs: McpServer = { name: 'docs', transport: 'stdio', command: 'npx', providers: [] };

function config(servers: Record<string, unknown>): string {
  return JSON.stringify({ mcpServers: servers }, null, 2) + '\n';
}

/** Real plugin host and adapters over an in-memory fs whose paths can be made to fail. */
function setup(initial: Partial<Record<ProviderId, string>> = {}) {
  const files = new Map(Object.entries(initial).map(([id, text]) => [`${id}.json`, text]));
  const unreadable = new Set<string>();
  const readOnly = new Set<string>();
  const denied = (path: string) => new Error(`EACCES: permission denied, open '${path}'`);
  const fs: PluginFs = {
    read: async (path) => {
      if (unreadable.has(path)) throw denied(path);
      return files.get(path) ?? null;
    },
    write: async (path, content) => {
      if (readOnly.has(path)) throw denied(path);
      files.set(path, content);
    },
    delete: async (path) => void files.delete(path),
    exists: async (path) => files.has(path),
    list: async () => [],
  };

  const registry = createPluginRegistry<CLIAgentPluginProvider>();
  for (const id of IDS) {
    registry.register({
      metadata: { id, name: id, description: id, websiteUrl: 'https://example.com' },
      capabilities: { mcp: { kind: 'supported', supportsHttp: true } },
      assets: {},
      validate: () => [],
      behavior: { mcp: passthroughMcpAdapter(`${id}.json`, [`${id}.legacy.json`]) },
    } as unknown as CLIAgentPluginProvider);
  }
  const logger = { ...noopLogger, warn: vi.fn() };
  const agentHost = new AgentPluginHost({
    scope: createScope({ label: 'test-mcp', logger: noopLogger }),
    registry,
    exec: { dispose: () => {} },
    dependencies: {},
    fs,
    env: async () => ({}),
    homeDir: '/home/ada',
    platform: 'linux',
  } as unknown as ConstructorParameters<typeof AgentPluginHost>[0]);
  const model = createAgentConfigMcpModel();
  const manager = new AgentMcpConfigManager(
    { agentHost, logger } as unknown as AgentConfigRuntimeDeps,
    model
  );

  return {
    files,
    unreadable,
    readOnly,
    logger,
    agentHost,
    manager,
    /** Names of the servers stored in a provider's config file. */
    stored: (id: ProviderId) =>
      Object.keys(JSON.parse(files.get(`${id}.json`) ?? '{}').mcpServers ?? {}),
    /** The servers as published to Settings. */
    servers: () => peek(model.states.list),
    /** Server name → providers, as published to Settings. */
    published: () => Object.fromEntries(peek(model.states.list).map((s) => [s.name, s.providers])),
  };
}

function ioError(...parts: string[]) {
  return {
    success: false,
    error: { type: 'io', message: expect.stringMatching(new RegExp(`^${parts.join('; ')}$`)) },
  };
}

describe('AgentMcpConfigManager partial failures', () => {
  describe('saveServer', () => {
    it('saves to the other providers and publishes them when one config is malformed', async () => {
      const t = setup({ beta: MALFORMED });

      const result = await t.manager.saveServer({ ...docs, providers: [...IDS] });

      expect(result).toEqual(ioError('beta: Expected an object .*'));
      expect(t.stored('alpha')).toEqual(['docs']);
      expect(t.stored('gamma')).toEqual(['docs']);
      expect(t.files.get('beta.json')).toBe(MALFORMED);
      expect(t.published()).toEqual({ docs: ['alpha', 'gamma'] });
    });

    it('saves to the other providers and publishes them when one config is read-only', async () => {
      const before = config({ other });
      const t = setup({ beta: before });
      t.readOnly.add('beta.json');

      const result = await t.manager.saveServer({ ...docs, providers: [...IDS] });

      expect(result).toEqual(ioError('beta: EACCES.*'));
      expect(t.stored('gamma')).toEqual(['docs']);
      expect(t.files.get('beta.json')).toBe(before);
      expect(t.published()).toEqual({ docs: ['alpha', 'gamma'], other: ['beta'] });
    });

    it('does not overwrite a selected provider whose config cannot be read', async () => {
      const before = config({ other });
      const t = setup({ beta: before });
      t.unreadable.add('beta.json');

      const result = await t.manager.saveServer({ ...docs, providers: [...IDS] });

      expect(result).toEqual(ioError('beta: EACCES.*'));
      expect(t.files.get('beta.json')).toBe(before);
      expect(t.published()).toEqual({ docs: ['alpha', 'gamma'] });
    });

    it('does not overwrite a selected provider whose read reports an error', async () => {
      const before = config({ other });
      const t = setup({ beta: before });
      const read = t.agentHost.readMcpServers.bind(t.agentHost);
      vi.spyOn(t.agentHost, 'readMcpServers').mockImplementation(async (id, env) =>
        id === 'beta' ? err({ type: 'invalid-state', message: 'not readable' }) : read(id, env)
      );

      const result = await t.manager.saveServer({ ...docs, providers: [...IDS] });

      expect(result).toEqual(ioError('beta: not readable'));
      expect(t.files.get('beta.json')).toBe(before);
      expect(t.published()).toEqual({ docs: ['alpha', 'gamma'] });
    });

    it('still removes the server from an unselected provider when a selected one fails', async () => {
      const t = setup({ alpha: MALFORMED, beta: config({ docs: { command: 'old' } }) });

      const result = await t.manager.saveServer({ ...docs, providers: ['alpha', 'gamma'] });

      expect(result).toEqual(ioError('alpha: Expected an object .*'));
      expect(t.stored('beta')).toEqual([]);
      expect(t.stored('gamma')).toEqual(['docs']);
      expect(t.published()).toEqual({ docs: ['gamma'] });
    });

    it('still saves to selected providers when removing from an unselected one fails', async () => {
      const t = setup({ alpha: config({ docs: { command: 'old' } }) });
      t.readOnly.add('alpha.json');

      const result = await t.manager.saveServer({ ...docs, providers: ['beta', 'gamma'] });

      expect(result).toEqual(ioError('alpha: EACCES.*'));
      expect(t.stored('beta')).toEqual(['docs']);
      expect(t.stored('gamma')).toEqual(['docs']);
      expect(t.published()).toEqual({ docs: ['alpha', 'beta', 'gamma'] });
    });

    it.each(['malformed', 'unreadable'])('ignores an unselected %s config', async (kind) => {
      const t = setup({ alpha: MALFORMED });
      if (kind === 'unreadable') t.unreadable.add('alpha.json');

      const result = await t.manager.saveServer({ ...docs, providers: ['beta', 'gamma'] });

      expect(result).toEqual(ok(undefined));
      expect(t.files.get('alpha.json')).toBe(MALFORMED);
      expect(t.published()).toEqual({ docs: ['beta', 'gamma'] });
    });

    it('names every provider that failed', async () => {
      const t = setup({ alpha: MALFORMED });
      t.readOnly.add('gamma.json');

      const result = await t.manager.saveServer({ ...docs, providers: [...IDS] });

      expect(result).toEqual(ioError('alpha: Expected an object .*', 'gamma: EACCES.*'));
      expect(t.published()).toEqual({ docs: ['beta'] });
    });
  });

  describe('removeServer', () => {
    const installed = () => ({
      alpha: config({ docs, other }),
      beta: config({ docs, other }),
      gamma: config({ docs, other }),
    });

    it('removes from the other providers and publishes the rest when one fails', async () => {
      const t = setup(installed());
      await t.manager.refresh();
      t.readOnly.add('beta.json');

      const result = await t.manager.removeServer('docs');

      expect(result).toEqual(ioError('beta: EACCES.*'));
      expect(t.stored('alpha')).toEqual(['other']);
      expect(t.stored('gamma')).toEqual(['other']);
      expect(t.files.get('beta.json')).toBe(installed().beta);
      expect(t.published()).toEqual({ docs: ['beta'], other: [...IDS] });
    });

    it('names every provider that failed', async () => {
      const t = setup(installed());
      t.readOnly.add('alpha.json').add('beta.json');

      const result = await t.manager.removeServer('docs');

      expect(result).toEqual(ioError('alpha: EACCES.*', 'beta: EACCES.*'));
      expect(t.published()).toEqual({ docs: ['alpha', 'beta'], other: [...IDS] });
    });
  });

  it('does not hand a removed server its env and headers on to the next one', async () => {
    const t = setup({
      alpha: config({
        first: { command: 'first', env: { TOKEN: 'secret' } },
        second: { command: 'second' },
        third: { url: 'https://third.example', headers: { Authorization: 'secret' } },
        fourth: { url: 'https://fourth.example' },
      }),
    });
    await t.manager.refresh();

    for (const name of ['first', 'third']) {
      expect(await t.manager.removeServer(name)).toEqual({ success: true });
    }

    expect(t.servers()).toMatchObject([
      { name: 'second', env: undefined, headers: undefined },
      { name: 'fourth', env: undefined, headers: undefined },
    ]);
  });

  it('clears the env of a server that no longer has one', async () => {
    const t = setup({ alpha: config({ docs: { command: 'npx', env: { TOKEN: 'secret' } } }) });
    await t.manager.refresh();

    await t.manager.saveServer({ ...docs, providers: ['alpha'] });

    expect(t.servers()).toMatchObject([{ name: 'docs', env: undefined }]);
  });

  it('removeServerForAgent publishes the canonical removal when a legacy file fails', async () => {
    const t = setup({ alpha: config({ docs, own: other }), beta: config({ docs }) });
    t.files.set('alpha.legacy.json', config({ docs, legacy: other }));
    await t.manager.refresh();
    // Changed outside the app: only a republish after the failure can pick this up.
    t.files.set('alpha.json', config({ docs, own: other, added: other }));
    t.readOnly.add('alpha.legacy.json');

    const result = await t.manager.removeServerForAgent('alpha', 'docs');

    expect(result).toEqual(ioError('EACCES.*'));
    expect(t.stored('alpha')).toEqual(['own', 'added']);
    expect(t.published()).toEqual({
      docs: ['alpha', 'beta'],
      legacy: ['alpha'],
      own: ['alpha'],
      added: ['alpha'],
    });
  });

  it('refresh lists the other providers when one config cannot be read', async () => {
    const t = setup({ alpha: config({ docs }), beta: config({ docs }), gamma: config({ other }) });
    t.unreadable.add('beta.json');

    await t.manager.refresh();

    expect(t.published()).toEqual({ docs: ['alpha'], other: ['gamma'] });
    expect(t.logger.warn).toHaveBeenCalledWith(expect.stringContaining('beta'), {
      error: expect.stringContaining('EACCES'),
    });
  });
});
