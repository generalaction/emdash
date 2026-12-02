import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { McpServer } from '@emdash/core/primitives/mcp/api';
import type { AgentConfigRuntime as AgentConfigRuntimeType } from '@emdash/core/runtimes/agent-config/node';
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

// The reviewer's reproduction table for #3207, against the real plugin host, agent-config
// runtime and Claude plugin, with a default root (`<home>`, `<home>/.claude`) and an alternate
// CLAUDE_CONFIG_DIR root in temp directories.

let base: string;
let home: string;
let alt: string;
let disposers: Array<() => Promise<void>>;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'emdash-provider-env-'));
  home = path.join(base, 'home');
  alt = path.join(base, 'claude-alt');
  await mkdir(home, { recursive: true });
  await mkdir(alt, { recursive: true });
  await writeMcp(home, { 'personal-mcp': { command: 'personal' }, 'shared-mcp': { command: 'p' } });
  await writeMcp(alt, { 'work-mcp': { command: 'work' }, 'shared-mcp': { command: 'w' } });
  disposers = [];
});

afterEach(async () => {
  for (const dispose of disposers) await dispose();
  await rm(base, { recursive: true, force: true });
});

describe.each([
  { label: 'CLAUDE_CONFIG_DIR configured', configured: true },
  { label: 'nothing configured', configured: false },
])('Claude provider env: $label', ({ configured }) => {
  const env = () => (configured ? { CLAUDE_CONFIG_DIR: alt } : undefined);
  const root = () => (configured ? alt : home);
  const otherRoot = () => (configured ? home : alt);

  it('spawn, hooks, auth, login and MCP all use the same config root', async () => {
    const { host, runtime } = makeRuntime();
    const other = await snapshotTree(otherRoot());

    const spawn = await host.buildAcpSpawn('claude', { cwd: base, env: env() });
    expect(spawn.success && spawn.data.env.CLAUDE_CONFIG_DIR).toBe(configured ? alt : undefined);

    // TUI hook install resolves its root from configRootContext(env), then writes there.
    const hooks = provider.behavior.hooks!;
    const [hookRoot] = hooks.resolveConfigRoots(await host.configRootContext(env()));
    expect(hookRoot).toBe(configured ? alt : path.join(home, '.claude'));
    await hooks.writeHooks(createLocalPluginFs(hookRoot!), []);
    await expect(runtime.hooksStatus('claude', env())).resolves.toEqual({
      state: 'installed',
      resolvedRoot: hookRoot,
    });

    await expect(runtime.refreshAuthStatus('claude', env())).resolves.toEqual({
      success: true,
      data: { kind: 'authenticated', account: configured ? 'work@alt' : 'personal@home' },
    });

    const login = await host.buildLoginCommand('claude', 'claude-login', env());
    expect(login.success && login.data.env.CLAUDE_CONFIG_DIR).toBe(configured ? alt : undefined);

    const listed = await runtime.listMcpForAgent('claude', env());
    expect(listed.success && listed.data.configRoot).toBe(root());
    expect(listed.success && names(listed.data.servers)).toEqual(
      configured ? ['work-mcp', 'shared-mcp'] : ['personal-mcp', 'shared-mcp']
    );

    // ACP session MCP: SessionMaterializer reads with the session env (unit-tested in core).
    const session = await host.readMcpServers('claude', env());
    expect(session.success && session.data.map((server) => server.name)).toEqual(
      configured ? ['work-mcp', 'shared-mcp'] : ['personal-mcp', 'shared-mcp']
    );

    const providerEnvs = configured ? { claude: env()! } : undefined;
    await expect(runtime.saveMcpServer(newServer, providerEnvs)).resolves.toEqual({
      success: true,
      data: undefined,
    });
    expect(Object.keys(await readMcp(root()))).toContain('new-mcp');
    expect(names(await publishedList(runtime))).toContain('new-mcp');

    await expect(
      runtime.removeMcpForAgent(
        'claude',
        'shared-mcp',
        providerEnvs,
        listed.success ? listed.data.configRoot : ''
      )
    ).resolves.toEqual({ success: true, data: undefined });
    expect(names(await publishedList(runtime))).not.toContain('shared-mcp');
    expect(Object.keys(await readMcp(root()))).not.toContain('shared-mcp');

    await expect(runtime.removeMcpServer('new-mcp', providerEnvs)).resolves.toEqual({
      success: true,
      data: undefined,
    });
    expect(Object.keys(await readMcp(root()))).not.toContain('new-mcp');

    // Nothing above wrote to the root that is not configured.
    expect(await snapshotTree(otherRoot())).toEqual(other);
  });
});

describe('Claude provider env: list, then the env changes, then remove', () => {
  it('refuses the removal instead of touching the root the list did not come from', async () => {
    const { runtime } = makeRuntime();
    const before = { home: await snapshotTree(home), alt: await snapshotTree(alt) };

    const listed = await runtime.listMcpForAgent('claude', { CLAUDE_CONFIG_DIR: alt });
    expect(listed.success && listed.data.configRoot).toBe(alt);

    // Settings now resolve no env (CLAUDE_CONFIG_DIR removed); the list is still the alt one.
    const removed = await runtime.removeMcpForAgent(
      'claude',
      'shared-mcp',
      undefined,
      listed.success ? listed.data.configRoot : undefined
    );

    expect(removed).toMatchObject({ success: false, error: { type: 'invalid-state' } });
    expect({ home: await snapshotTree(home), alt: await snapshotTree(alt) }).toEqual(before);
  });
});

describe('Claude provider env: MCP reads under a half-typed value', () => {
  it.each([
    { label: 'an empty CLAUDE_CONFIG_DIR', dir: () => '' },
    { label: 'a directory that does not exist', dir: () => path.join(base, 'not-yet') },
  ])('write nothing for $label', async ({ dir }) => {
    const { runtime } = makeRuntime();
    const env = { CLAUDE_CONFIG_DIR: dir() };
    const before = {
      home: await snapshotTree(home),
      alt: await snapshotTree(alt),
      base: await readdir(base),
      cwd: await readdir(process.cwd()),
    };

    await runtime.mcp.refresh({ claude: env });
    await runtime.listMcpForAgent('claude', env);
    await runtime.hooksStatus('claude', env);

    expect({
      home: await snapshotTree(home),
      alt: await snapshotTree(alt),
      base: await readdir(base),
      cwd: await readdir(process.cwd()),
    }).toEqual(before);
  });
});

const newServer: McpServer = {
  name: 'new-mcp',
  transport: 'stdio',
  command: 'new',
  args: [],
  providers: ['claude'],
};

function makeRuntime(): { host: AgentPluginHost; runtime: AgentConfigRuntimeType } {
  const registry = createPluginRegistry<CLIAgentPluginProvider>();
  registry.register(provider as unknown as CLIAgentPluginProvider);
  const exec: IExecutionContext = {
    supportsLocalSpawn: true,
    exec: vi.fn(
      async (
        _command: string,
        args: string[] = [],
        opts: { env?: Record<string, string> } = {}
      ) => {
        if (args.join(' ') !== 'auth status') return { stdout: '', stderr: '' };
        const email = opts.env?.CLAUDE_CONFIG_DIR === alt ? 'work@alt' : 'personal@home';
        return { stdout: JSON.stringify({ email }), stderr: '' };
      }
    ),
    execStreaming: vi.fn(async () => ({ exitCode: 0 })),
    dispose: vi.fn(),
  } as unknown as IExecutionContext;
  const scope = createScope({ label: 'provider-env-test', logger: noopLogger });
  const host = new AgentPluginHost({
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
    env: async () => ({ HOME: home, PATH: '/bin', USER: 'ada' }),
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

async function publishedList(runtime: AgentConfigRuntimeType): Promise<McpServer[]> {
  const lease = runtime.mcpLiveHost().acquireState(undefined, 'list');
  const source = await lease.ready();
  try {
    return (await source.snapshot()).data as McpServer[];
  } finally {
    await lease.release();
  }
}

function names(servers: Array<{ name: string }>): string[] {
  return servers.map((server) => server.name);
}

async function writeMcp(dir: string, mcpServers: Record<string, unknown>): Promise<void> {
  await writeFile(path.join(dir, '.claude.json'), JSON.stringify({ mcpServers }, null, 2));
}

async function readMcp(dir: string): Promise<Record<string, unknown>> {
  const raw = JSON.parse(await readFile(path.join(dir, '.claude.json'), 'utf8'));
  return raw.mcpServers ?? {};
}

async function snapshotTree(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(dir, file)] = await readFile(file, 'utf8');
  }
  return files;
}
