import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgentConfigRuntime } from '@emdash/core/runtimes/agent-config/node';
import {
  AgentPluginHost,
  createPluginRegistry,
  type CLIAgentPluginProvider,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { createLocalPluginFs } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import type { IExecutionContext } from '@emdash/core/services/exec/api';
import { createScope } from '@emdash/shared/concurrency';
import { noopLogger } from '@emdash/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { provider } from './index';

// The round-trip fixture from the #3814 review, against the real plugin host, agent-config
// runtime and Rovo plugin, with a temporary home.
const DOCS_URL = 'https://docs.example.com/mcp?readonly=1';
const fixture = {
  mcpServers: {
    playwright: {
      command: 'npx',
      args: ['-y', '@playwright/mcp', '--user-data-dir', '/Users/me/Browser Profiles/mcp'],
      env: { BROWSER: 'chromium', PROFILE_NAME: 'work profile' },
      transport: 'stdio',
      enable_instructions: false,
    },
    docs: {
      url: DOCS_URL,
      headers: { Authorization: 'Bearer token' },
      transport: 'http',
      enable_instructions: true,
    },
    legacy: {
      url: 'https://example.com/v1/sse',
      transport: 'sse',
      enable_instructions: false,
    },
    // Rovo reads a server with a command and no `transport` as stdio.
    local: {
      command: 'node',
      args: ['server.js', '--port', '3000'],
      env: { LOG_LEVEL: 'debug' },
    },
  },
};

let home: string;
let disposers: Array<() => Promise<void>>;
const mcpFile = () => path.join(home, '.rovo', 'mcp.json');

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'emdash-rovo-mcp-'));
  await mkdir(path.join(home, '.rovo'));
  await writeFile(mcpFile(), JSON.stringify(fixture, null, 2) + '\n');
  disposers = [];
});

afterEach(async () => {
  for (const dispose of disposers) await dispose();
  await rm(home, { recursive: true, force: true });
});

describe('Rovo MCP settings', () => {
  it('changes only the edited URL in ~/.rovo/mcp.json', async () => {
    const { runtime } = makeRuntime();
    const before = await readFile(mcpFile(), 'utf8');

    const docs = (await runtime.mcp.refresh()).find((server) => server.name === 'docs');
    expect(docs).toMatchObject({ transport: 'http', url: DOCS_URL, providers: ['rovo'] });
    const editedUrl = 'https://docs.example.com/v2/mcp?readonly=1';
    const saved = await runtime.mcp.saveServer({ ...docs!, url: editedUrl });

    expect(saved.success).toBe(true);
    // Args with spaces, env, the query string, `enable_instructions`, the SSE server's transport,
    // the server with no transport and every entry's key order stay as they were.
    expect(await readFile(mcpFile(), 'utf8')).toBe(before.replace(DOCS_URL, editedUrl));
  });

  it('keeps Rovo server keys distinct when a nested name matches another key', async () => {
    const { runtime } = makeRuntime();
    const mcpServers = {
      local: { ...fixture.mcpServers.local, name: 'docs' },
      docs: fixture.mcpServers.docs,
    };
    const before = JSON.stringify({ mcpServers }, null, 2) + '\n';
    await writeFile(mcpFile(), before);

    const servers = await runtime.mcp.refresh();
    const docs = servers.find((server) => server.name === 'docs');
    const editedUrl = 'https://docs.example.com/v2/mcp';
    const saved = await runtime.mcp.saveServer({ ...docs!, url: editedUrl });

    expect(saved.success).toBe(true);
    expect(await readFile(mcpFile(), 'utf8')).toBe(before.replace(DOCS_URL, editedUrl));
    expect(servers.map((server) => server.name)).toEqual(['local', 'docs']);
  });

  it('adds no transport to a server that had none, unless it changes kind', async () => {
    const { runtime } = makeRuntime();
    const local = (await runtime.mcp.refresh()).find((server) => server.name === 'local');
    expect(local).toMatchObject({ transport: 'stdio', command: 'node' });

    await runtime.mcp.saveServer({ ...local!, args: ['server.js', '--port', '4000'] });
    expect(await readServer('local')).toEqual({
      command: 'node',
      args: ['server.js', '--port', '4000'],
      env: { LOG_LEVEL: 'debug' },
    });

    const { command: _command, args: _args, env: _env, ...rest } = local!;
    await runtime.mcp.saveServer({
      ...rest,
      transport: 'http',
      url: 'https://local.example.com/mcp',
    });
    expect(await readServer('local')).toEqual({
      url: 'https://local.example.com/mcp',
      transport: 'http',
    });
  });

  it('lists the servers for MCP settings, while ACP chats leave loading them to Rovo', async () => {
    const { host } = makeRuntime();

    const read = await host.readMcpServers('rovo');

    expect(read.success && read.data.map((server) => server.name)).toEqual([
      'playwright',
      'docs',
      'legacy',
      'local',
    ]);
    // ACP sessions send no `mcpServers`, so Rovo's review and disabled list still apply.
    expect(host.get('rovo')?.capabilities.mcp).toMatchObject({ agentLoadsConfig: true });
  });
});

async function readServer(name: string) {
  return JSON.parse(await readFile(mcpFile(), 'utf8')).mcpServers[name];
}

function makeRuntime() {
  const registry = createPluginRegistry<CLIAgentPluginProvider>();
  registry.register(provider as unknown as CLIAgentPluginProvider);
  const exec = {
    supportsLocalSpawn: true,
    exec: vi.fn(async () => ({ stdout: '', stderr: '' })),
    execStreaming: vi.fn(async () => ({ exitCode: 0 })),
    dispose: vi.fn(),
  } as unknown as IExecutionContext;
  const scope = createScope({ label: 'rovo-mcp-settings-test', logger: noopLogger });
  const host = new AgentPluginHost({
    scope,
    registry,
    exec,
    dependencies: {
      resolve: async (id) => ({
        success: true,
        data: {
          id,
          command: 'rovo',
          path: '/opt/rovo',
          realpath: '/opt/rovo',
          source: { kind: 'auto' },
        },
      }),
    },
    fs: createLocalPluginFs(home),
    env: async () => ({ HOME: home, PATH: '/bin' }),
    homeDir: home,
    platform: 'linux',
  });
  const runtime = new AgentConfigRuntime({
    scope,
    agentHost: host,
    ptySpawner: {
      spawn: () => {
        throw new Error('not used');
      },
    },
    logger: noopLogger,
    platform: 'linux',
  });
  disposers.push(() => runtime.dispose());
  return { host, runtime };
}
