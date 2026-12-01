import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { McpServer } from '@emdash/core/primitives/mcp/api';
import {
  AgentConfigRuntime,
  createAgentConfigProcedures,
} from '@emdash/core/runtimes/agent-config/node';
import {
  AgentPluginHost,
  createPluginRegistry,
  type CLIAgentPluginProvider,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { createLocalPluginFs } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import type { IExecutionContext } from '@emdash/core/services/exec/api';
import { pluginRegistry } from '@emdash/plugins/agents';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentsContract } from '@core/features/agents/api';
import { createAgentsWireController } from '@core/features/agents/node/wire-controller';
import { mcpContract } from '@core/features/mcp/api';
import { createMcpWireController } from '@core/features/mcp/node/wire-controller';
import type { ProviderOverrideSettings } from '@core/services/settings/node/provider-settings-service';

const settingsEnv = { CLAUDE_CONFIG_DIR: '/settings/claude' };
// Codex's MCP root does not follow its env, so MCP calls must not carry it.
const codexEnv = { OPENAI_API_KEY: 'zz-codex-not-for-mcp-zz' };
const injected = { CLAUDE_CONFIG_DIR: '/victim', LD_PRELOAD: '/tmp/evil.so' };

/** Provider Settings as main reads them, from a mutable provider id → env map. */
function settingsOf(envs: Record<string, Record<string, string>>): ProviderOverrideSettings {
  return {
    getItem: async (id: string) => (envs[id] ? { env: envs[id] } : undefined),
    getAll: async () => Object.fromEntries(Object.entries(envs).map(([id, env]) => [id, { env }])),
  } as unknown as ProviderOverrideSettings;
}

function spyLogger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  return { ...noopLogger, warn: vi.fn() } as Logger & { warn: ReturnType<typeof vi.fn> };
}

describe('renderer calls cannot supply a provider env', () => {
  const fixedSettings = settingsOf({ claude: settingsEnv, codex: codexEnv });

  it('drops an `env` sent to the MCP contract and uses the Settings env', async () => {
    const removeMcpForAgent = vi.fn(async () => ok(undefined));
    const listMcpForAgent = vi.fn(async () => ok({ servers: [] }));
    const saveMcpServer = vi.fn(async () => ok(undefined));
    const removeMcpServer = vi.fn(async () => ok(undefined));
    const refreshMcpServers = vi.fn(async () => {});
    const agentConfig = {
      removeMcpForAgent,
      listMcpForAgent,
      saveMcpServer,
      removeMcpServer,
      refreshMcpServers,
    };
    const controller = createMcpWireController({
      runtimes: { client: async () => ok({ agentConfig }) } as never,
      providerSettings: fixedSettings,
    });
    const wire = createTestWire(mcpContract, controller);
    const forged = { env: injected, providerEnvs: { claude: injected } } as object;
    const host = LOCAL_HOST_REF;
    try {
      await wire.client.removeForAgent({ host, providerId: 'claude', name: 'victim', ...forged });
      await wire.client.listForAgent({ host, providerId: 'claude', ...forged });
      await wire.client.listForAgent({ host, providerId: 'codex', ...forged });
      await wire.client.saveServer({ host, server, ...forged });
      await wire.client.removeServer({ host, name: 'victim', ...forged });
    } finally {
      await wire.dispose();
    }

    const claudeOnly = { claude: settingsEnv };
    expect(removeMcpForAgent).toHaveBeenCalledWith(
      {
        providerId: 'claude',
        name: 'victim',
        providerEnvs: claudeOnly,
        expectedConfigRoot: undefined,
      },
      expect.anything()
    );
    expect(listMcpForAgent).toHaveBeenCalledWith(
      { providerId: 'claude', env: settingsEnv },
      expect.anything()
    );
    expect(listMcpForAgent).toHaveBeenCalledWith(
      { providerId: 'codex', env: undefined },
      expect.anything()
    );
    expect(saveMcpServer).toHaveBeenCalledWith(
      { server, providerEnvs: claudeOnly },
      expect.anything()
    );
    expect(removeMcpServer).toHaveBeenCalledWith(
      { name: 'victim', providerEnvs: claudeOnly },
      expect.anything()
    );
    for (const fn of Object.values(agentConfig)) {
      const calls = JSON.stringify(fn.mock.calls);
      for (const value of ['evil.so', '/victim', codexEnv.OPENAI_API_KEY]) {
        expect(calls).not.toContain(value);
      }
    }
    // The contracts themselves have no env fields, independently of the controllers.
    const parsed = [
      mcpContract.removeForAgent.input.parse({ host, providerId: 'c', name: 'n', ...forged }),
      mcpContract.listForAgent.input.parse({ host, providerId: 'c', ...forged }),
      mcpContract.saveServer.input.parse({ host, server, ...forged }),
      mcpContract.removeServer.input.parse({ host, name: 'n', ...forged }),
      agentsContract.hooksStatus.input.parse({ host, providerId: 'c', ...forged }),
      agentsContract.startLogin.input.parse({ host, providerId: 'c', methodId: 'm', ...forged }),
      agentsContract.refreshAuthStatus.input.parse({ host, providerId: 'c', ...forged }),
    ];
    for (const input of parsed) {
      expect(input).not.toHaveProperty('env');
      expect(input).not.toHaveProperty('providerEnvs');
    }
  });

  it('drops an `env` sent to the agents contract and uses the Settings env', async () => {
    const hooksStatus = vi.fn(async () => ({ state: 'installed' as const, resolvedRoot: '/r' }));
    const startLogin = vi.fn(async () => ok(undefined));
    const refreshAuthStatus = vi.fn(async () => ok({ kind: 'unknown' as const }));
    const agentConfig = { hooksStatus, startLogin, refreshAuthStatus };
    const controller = createAgentsWireController({
      operations: {} as never,
      runtimes: { client: async () => ok({ agentConfig }) } as never,
      providerSettings: fixedSettings,
      logger: noopLogger,
    });
    const wire = createTestWire(agentsContract, controller);
    const forged = { env: injected } as object;
    try {
      await wire.client.hooksStatus({ host: LOCAL_HOST_REF, providerId: 'claude', ...forged });
      await wire.client.startLogin({
        host: LOCAL_HOST_REF,
        providerId: 'claude',
        methodId: 'claude-login',
        ...forged,
      });
      await wire.client.refreshAuthStatus({
        host: LOCAL_HOST_REF,
        providerId: 'claude',
        ...forged,
      });
    } finally {
      await wire.dispose();
    }

    expect(hooksStatus).toHaveBeenCalledWith(
      { providerId: 'claude', env: settingsEnv },
      expect.anything()
    );
    expect(startLogin).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'claude', env: settingsEnv }),
      expect.anything()
    );
    expect(refreshAuthStatus).toHaveBeenCalledWith(
      { providerId: 'claude', env: settingsEnv },
      expect.anything()
    );
    for (const fn of Object.values(agentConfig)) {
      const calls = JSON.stringify(fn.mock.calls);
      expect(calls).not.toContain('evil.so');
      expect(calls).not.toContain('/victim');
    }
  });
});

describe('list refreshes after a settings change', () => {
  it('queues list refreshes after settings changes and logs a failed one', async () => {
    const envs: Record<string, Record<string, string>> = {};
    const updateSettings = vi.fn(async (id: string, config: { env?: Record<string, string> }) => {
      envs[id] = config.env ?? {};
    });
    let releaseFirst!: () => void;
    const refreshCalls: unknown[] = [];
    const refreshMcpServers = vi.fn(async (input: { providerEnvs?: unknown }) => {
      refreshCalls.push(input.providerEnvs);
      if (refreshCalls.length === 1) {
        await new Promise<void>((resolve) => (releaseFirst = resolve));
        throw new Error('first refresh failed');
      }
    });
    const invalidateAuthStatus = vi.fn(async () => ok(undefined));
    const logger = spyLogger();
    const agents = createAgentsWireController({
      operations: { updateSettings } as never,
      runtimes: {
        client: async () => ok({ agentConfig: { refreshMcpServers, invalidateAuthStatus } }),
      } as never,
      providerSettings: settingsOf(envs),
      logger,
    });
    const update = (dir: string) =>
      agents.call('updateSettings', {
        host: LOCAL_HOST_REF,
        id: 'claude',
        config: { env: { CLAUDE_CONFIG_DIR: dir } },
      });

    const first = update('/a');
    await vi.waitFor(() => expect(refreshCalls).toHaveLength(1));
    const second = update('/b');
    await vi.waitFor(() => expect(invalidateAuthStatus).toHaveBeenCalledTimes(2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The second refresh waits for the first, so the older one cannot land last.
    expect(refreshCalls).toHaveLength(1);
    releaseFirst();

    await expect(Promise.all([first, second])).resolves.toEqual([ok(undefined), ok(undefined)]);
    expect(refreshCalls).toEqual([
      { claude: { CLAUDE_CONFIG_DIR: '/a' } },
      { claude: { CLAUDE_CONFIG_DIR: '/b' } },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { error: 'Error' });
  });
});

describe('Settings env change through updateSettings', () => {
  let base: string | undefined;

  afterEach(async () => {
    if (base) await rm(base, { recursive: true, force: true });
    base = undefined;
  });

  it('republishes the MCP list before resolving, so the next save lands in the new root', async () => {
    base = await mkdtemp(path.join(tmpdir(), 'emdash-desktop-provider-env-'));
    const home = path.join(base, 'home');
    const alt = path.join(base, 'claude-alt');
    await mkdir(home, { recursive: true });
    await mkdir(alt, { recursive: true });
    await writeMcp(home, { 'personal-mcp': { command: 'p' } });
    await writeMcp(alt, { 'work-mcp': { command: 'w' } });

    const stored: Record<string, Record<string, string>> = {};
    const providerSettings = settingsOf(stored);
    const updateSettings = vi.fn(async (id: string, config: { env?: Record<string, string> }) => {
      if (config.env && Object.keys(config.env).length > 0) stored[id] = config.env;
      else delete stored[id];
    });

    const exec = vi.fn(async (_cmd: string, _args?: string[], _opts?: { env?: object }) => ({
      stdout: '{}',
      stderr: '',
    }));
    const authProbes = () =>
      exec.mock.calls.filter(([, args]) => args?.join(' ') === 'auth status');
    const runtime = makeRuntime(home, exec);
    const procedures = createAgentConfigProcedures(runtime);
    const refreshAuthStatus = vi.spyOn(procedures, 'refreshAuthStatus');
    const refreshMcpServers = vi.spyOn(procedures, 'refreshMcpServers');
    const runtimes = { client: async () => ok({ agentConfig: procedures }) } as never;
    const logger = noopLogger;
    const agents = createAgentsWireController({
      operations: { updateSettings } as never,
      runtimes,
      providerSettings,
      logger,
    });
    const mcp = createMcpWireController({ runtimes, providerSettings });
    try {
      await agents.call('updateSettings', {
        host: LOCAL_HOST_REF,
        id: 'claude',
        config: { env: { CLAUDE_CONFIG_DIR: alt } },
      });

      // Already republished from the new root when updateSettings resolved.
      expect((await publishedList(runtime)).map((s) => s.name)).toEqual(['work-mcp']);
      // Saving never runs the agent CLI: the status is only invalidated.
      expect(refreshAuthStatus).not.toHaveBeenCalled();
      expect(authProbes()).toHaveLength(0);
      expect(runtime.install.getAuth('claude').status).toEqual({ kind: 'unknown' });
      // The next reader probes once, under the then-current env.
      await agents.call('refreshAuthStatus', { host: LOCAL_HOST_REF, providerId: 'claude' });
      expect(authProbes()).toHaveLength(1);
      expect(authProbes()[0]?.[2]?.env).toMatchObject({ CLAUDE_CONFIG_DIR: alt });

      await expect(mcp.call('saveServer', { host: LOCAL_HOST_REF, server })).resolves.toEqual(
        ok(undefined)
      );
      expect(Object.keys(await readMcp(alt))).toEqual(['work-mcp', 'new-mcp']);
      expect(Object.keys(await readMcp(home))).toEqual(['personal-mcp']);

      // A per-agent removal lands in the listed root and republishes the list in the same call.
      const listed = await mcp.call('listForAgent', { host: LOCAL_HOST_REF, providerId: 'claude' });
      const expectedConfigRoot = (listed as { data: { configRoot?: string } }).data.configRoot;
      expect(expectedConfigRoot).toBe(alt);
      const refreshes = refreshMcpServers.mock.calls.length;
      await expect(
        mcp.call('removeForAgent', {
          host: LOCAL_HOST_REF,
          providerId: 'claude',
          name: 'new-mcp',
          expectedConfigRoot,
        })
      ).resolves.toEqual(ok(undefined));
      expect(refreshMcpServers.mock.calls.length).toBe(refreshes);
      expect((await publishedList(runtime)).map((s) => s.name)).toEqual(['work-mcp']);
      expect(Object.keys(await readMcp(alt))).toEqual(['work-mcp']);

      // Removing the env goes back to the default root just as directly.
      await agents.call('updateSettings', { host: LOCAL_HOST_REF, id: 'claude', config: {} });
      expect((await publishedList(runtime)).map((s) => s.name)).toEqual(['personal-mcp']);
      await mcp.call('removeServer', { host: LOCAL_HOST_REF, name: 'personal-mcp' });
      expect(Object.keys(await readMcp(home))).toEqual([]);
      expect(Object.keys(await readMcp(alt))).toEqual(['work-mcp']);
    } finally {
      await runtime.dispose();
    }
  });
});

const server: McpServer = {
  name: 'new-mcp',
  transport: 'stdio',
  command: 'new',
  args: [],
  providers: ['claude'],
};

function makeRuntime(home: string, execFn: (...args: never[]) => unknown): AgentConfigRuntime {
  const registry = createPluginRegistry<CLIAgentPluginProvider>();
  registry.register(pluginRegistry.get('claude')!);
  const exec = {
    supportsLocalSpawn: true,
    exec: execFn,
    execStreaming: vi.fn(async () => ({ exitCode: 0 })),
    dispose: vi.fn(),
  } as unknown as IExecutionContext;
  const scope = createScope({ label: 'desktop-provider-env-test', logger: noopLogger });
  const agentHost = new AgentPluginHost({
    scope,
    registry,
    exec,
    dependencies: {
      resolve: async (id) => ({
        success: true,
        data: {
          id,
          command: 'claude',
          path: '/opt/claude',
          realpath: '/opt/claude',
          source: { kind: 'auto' },
        },
      }),
    },
    fs: createLocalPluginFs(home),
    env: async () => ({ HOME: home, PATH: '/bin' }),
    homeDir: home,
    platform: 'linux',
  });
  return new AgentConfigRuntime({
    scope,
    agentHost,
    ptySpawner: {
      spawn: () => {
        throw new Error('not used');
      },
    },
    logger: noopLogger,
    platform: 'linux',
  });
}

async function publishedList(runtime: AgentConfigRuntime): Promise<McpServer[]> {
  const lease = runtime.mcpLiveHost().acquireState(undefined, 'list');
  const source = await lease.ready();
  try {
    return (await source.snapshot()).data as McpServer[];
  } finally {
    await lease.release();
  }
}

async function writeMcp(dir: string, mcpServers: Record<string, unknown>): Promise<void> {
  await writeFile(path.join(dir, '.claude.json'), JSON.stringify({ mcpServers }, null, 2));
}

async function readMcp(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(dir, '.claude.json'), 'utf8')).mcpServers ?? {};
}
