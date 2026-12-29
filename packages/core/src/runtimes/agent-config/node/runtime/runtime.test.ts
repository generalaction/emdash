import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { noopLogger } from '@emdash/shared/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServer } from '#primitives/mcp/api';
import type {
  AgentAuthContext,
  AgentAuthStatus,
  CLIAgentPluginProvider,
  McpServerRegistration,
  PluginFs,
} from '#services/agent-plugins/api/plugins';
import { AgentPluginHost, createPluginRegistry } from '#services/agent-plugins/api/plugins';
import { passthroughMcpAdapter } from '#services/agent-plugins/api/plugins/helpers/mcp';
import {
  NodeExecutionContext,
  type ExecContextOptions,
  type IExecutionContext,
} from '#services/exec/api';
import { FakePtySpawner } from '#services/pty/testing';
import { AgentConfigRuntime } from './runtime';

class FakeExecutionContext implements IExecutionContext {
  readonly exec = vi.fn(
    async (_command: string, _args: string[] = [], _opts: ExecContextOptions = {}) => {
      return { stdout: '', stderr: '' };
    }
  );
  readonly execStreaming = vi.fn(
    async (
      _command: string,
      _args: string[],
      _onChunk: (chunk: string) => boolean,
      _opts: { signal?: AbortSignal } = {}
    ) => ({ exitCode: 0 })
  );
  readonly dispose = vi.fn();
}

// The auth runtime tears sessions down itself, so kill must not emit an exit.
function makePtySpawner(): FakePtySpawner {
  return new FakePtySpawner({ exitOnKill: false });
}

function jsonFile(data: unknown): string {
  return JSON.stringify(data, null, 2) + '\n';
}

class MemoryPluginFs implements PluginFs {
  private readonly files = new Map<string, string>();

  async read(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  async write(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }

  async delete(path: string): Promise<void> {
    const prefix = `${path}/`;
    for (const key of [...this.files.keys()]) {
      if (key === path || key.startsWith(prefix)) this.files.delete(key);
    }
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  async list(path: string): Promise<string[]> {
    const prefix = `${path}/`;
    const entries = new Set<string>();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const entry = key.slice(prefix.length).split('/')[0];
      if (entry) entries.add(entry);
    }
    return [...entries].sort();
  }

  /** No links in memory: a path that exists (as a file or a folder of files) is its own real path. */
  async realpath(path: string): Promise<string | null> {
    const prefix = `${path}/`;
    const exists = [...this.files.keys()].some((key) => key === path || key.startsWith(prefix));
    return exists ? `/memory/${path}` : null;
  }
}

describe('AgentConfigRuntime', () => {
  it('resolves auth spawn context from embedded dependency state and allowlisted env', async () => {
    const authCheckStatus = vi.fn(async (_ctx: AgentAuthContext) => ({
      kind: 'authenticated' as const,
    }));
    const { runtime } = makeRuntime({ authCheckStatus });

    const result = await runtime.refreshAuthStatus('claude');

    expect(result.success).toBe(true);
    expect(authCheckStatus).toHaveBeenCalledTimes(1);
    const ctx = authCheckStatus.mock.calls[0]?.[0];
    expect(ctx?.cli).toBe('/opt/fake-agent');
    expect(ctx?.env.ANTHROPIC_API_KEY).toBe('secret');
    expect(ctx?.env.UNSAFE_ENV).toBeUndefined();
    expect(ctx?.env.SHELL).toBe('/bin/zsh');
    await runtime.dispose();
  });

  it('saves and lists MCP servers through provider behavior', async () => {
    const { runtime } = makeRuntime();
    const server: McpServer = {
      name: 'filesystem',
      transport: 'stdio',
      command: 'fs-mcp',
      args: ['/tmp'],
      providers: ['claude'],
    };

    const saved = await runtime.saveMcpServer(server);
    const listed = await runtime.listMcpForAgent('claude');

    expect(saved.success).toBe(true);
    expect(listed).toEqual(ok({ servers: [server], configRoot: '/home/ada' }));
    await runtime.dispose();
  });

  it('removes MCP servers from a specific provider', async () => {
    const { runtime } = makeRuntime();
    const server: McpServer = {
      name: 'filesystem',
      transport: 'stdio',
      command: 'fs-mcp',
      providers: ['claude'],
    };

    await expect(runtime.saveMcpServer(server)).resolves.toEqual(ok(undefined));
    await expect(runtime.removeMcpForAgent('claude', 'filesystem')).resolves.toEqual(ok(undefined));
    await expect(runtime.listMcpForAgent('claude')).resolves.toEqual(
      ok({ servers: [], configRoot: '/home/ada' })
    );
    await runtime.dispose();
  });

  // Guards ed1df6d891 (#1333): a provider whose MCP config cannot be written made save/remove
  // report success; the failure must reach the caller.
  it('reports a failed MCP config write or removal instead of success', async () => {
    const failing = new Error('EACCES: permission denied');
    const { runtime } = makeRuntime({
      mcp: {
        readServers: vi.fn(async () => []),
        writeServers: vi.fn(async () => {
          throw failing;
        }),
        removeServer: vi.fn(async () => {
          throw failing;
        }),
      } as unknown as NonNullable<CLIAgentPluginProvider['behavior']['mcp']>,
    });
    const server: McpServer = {
      name: 'filesystem',
      transport: 'stdio',
      command: 'fs-mcp',
      providers: ['claude'],
    };

    expect((await runtime.saveMcpServer(server)).success).toBe(false);
    expect((await runtime.removeMcpServer('filesystem')).success).toBe(false);
    await runtime.dispose();
  });

  describe('MCP config files with prototype-like keys', () => {
    const proto = Object.prototype as Record<string, unknown>;
    afterEach(() => {
      delete proto.polluted;
    });

    async function publishedList(runtime: AgentConfigRuntime): Promise<McpServer[]> {
      const lease = runtime.mcpLiveHost().acquireState(undefined, 'list');
      const source = await lease.ready();
      try {
        return (await source.snapshot()).data as McpServer[];
      } finally {
        await lease.release();
      }
    }

    it('does not pollute Object.prototype when a config file env carries __proto__', async () => {
      const { runtime, fs } = makeRuntime({ mcp: passthroughMcpAdapter('.claude.json') });
      await fs.write(
        '.claude.json',
        jsonFile({ mcpServers: { srv: { command: 'x', env: { A: '1' } } } })
      );
      await runtime.mcp.refresh();
      // Raw text: `JSON.parse` turns this `__proto__` into an own key of `env`.
      await fs.write(
        '.claude.json',
        '{"mcpServers":{"srv":{"command":"x","env":{"A":"2","__proto__":{"polluted":"yes"}}}}}'
      );
      await runtime.mcp.refresh();

      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      const [server] = await publishedList(runtime);
      expect(server?.env?.A).toBe('2');
      expect(Object.hasOwn(server?.env ?? {}, '__proto__')).toBe(true);
      expect(Object.getPrototypeOf(server?.env)).toBe(Object.prototype);
      await runtime.dispose();
    });

    it.each(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString'])(
      'saves, lists and removes a server named %s like any other',
      async (name) => {
        const { runtime, fs } = makeRuntime({ mcp: passthroughMcpAdapter('.claude.json') });
        await fs.write('.claude.json', jsonFile({ mcpServers: { other: { command: 'y' } } }));
        await runtime.mcp.refresh();

        const server: McpServer = { name, transport: 'stdio', command: 'x', providers: ['claude'] };
        await expect(runtime.saveMcpServer(server)).resolves.toEqual(ok(undefined));
        expect((await publishedList(runtime)).map((entry) => entry.name)).toEqual(['other', name]);
        const written = JSON.parse((await fs.read('.claude.json')) ?? '{}');
        expect(Object.keys(written.mcpServers)).toEqual(['other', name]);

        await expect(runtime.removeMcpServer(name)).resolves.toEqual(ok(undefined));
        expect((await publishedList(runtime)).map((entry) => entry.name)).toEqual(['other']);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        await runtime.dispose();
      }
    );
  });

  it('creates and removes local skills through plugin fs', async () => {
    const { runtime } = makeRuntime();

    const created = await runtime.createSkill({
      name: 'reviewer',
      description: 'Review code changes',
      content: 'Check the diff carefully.',
    });
    const removed = await runtime.removeSkill('reviewer');

    expect(created.success).toBe(true);
    if (created.success) {
      expect(created.data).toHaveLength(1);
      expect(created.data[0]?.installId).toBe('reviewer');
      expect(created.data[0]?.description).toBe('Review code changes');
    }
    expect(removed).toEqual(ok({ skills: [], notice: undefined }));
    await runtime.dispose();
  });

  it('starts login through a managed PTY and exposes output', async () => {
    const ptySpawner = makePtySpawner();
    const { runtime } = makeRuntime({ ptySpawner });

    const started = await runtime.startLogin('claude', 'login');

    expect(started).toEqual(ok(undefined));
    expect(ptySpawner.processes).toHaveLength(1);
    expect(ptySpawner.specs[0]).toMatchObject({
      invocation: { kind: 'argv', executable: '/opt/fake-agent', argv: [] },
      cwd: '/home/ada',
      cols: 120,
      rows: 30,
    });

    ptySpawner.processes[0]?.emitData('Open https://example.com/login\n');
    expect((await runtime.loginOutputLog('claude')?.snapshot())?.data.text).toBe(
      'Open https://example.com/login\n'
    );

    expect(runtime.sendLoginInput('claude', 'code\n')).toEqual(ok(undefined));
    expect(ptySpawner.processes[0]?.writes).toEqual(['code\n']);
    await runtime.dispose();
  });

  it('spawns the login PTY at client-provided dimensions', async () => {
    const ptySpawner = makePtySpawner();
    const { runtime } = makeRuntime({ ptySpawner });

    const started = await runtime.startLogin('claude', 'login', { cols: 137, rows: 41 });

    expect(started).toEqual(ok(undefined));
    expect(ptySpawner.specs[0]).toMatchObject({ cols: 137, rows: 41 });
    await runtime.dispose();
  });

  it('launches a Windows cmd login provider through cmd.exe', async () => {
    const ptySpawner = makePtySpawner();
    const providerPath = 'C:\\Program Files\\npm\\fake-agent.cmd';
    const { runtime } = makeRuntime({ ptySpawner, platform: 'win32', providerPath });

    const started = await runtime.startLogin('claude', 'login');

    expect(started).toEqual(ok(undefined));
    expect(ptySpawner.specs[0]).toMatchObject({
      invocation: {
        kind: 'windows-command-line',
        executable: 'C:\\Windows\\System32\\cmd.exe',
        rawArguments: expect.stringContaining(providerPath),
      },
      cwd: '/home/ada',
    });
    await runtime.dispose();
  });

  it('runs a Windows cmd authentication probe with the sanitized environment', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'emdash-auth-cmd-'));
    const cmdWrapper = path.join(dir, 'cmd-wrapper');
    const providerPath = path.join(dir, 'fake-agent.cmd');
    await writeFile(cmdWrapper, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n', 'utf8');
    await chmod(cmdWrapper, 0o755);
    const sourceEnv = {
      Path: dir,
      PATHEXT: '.CMD',
      ComSpec: cmdWrapper,
      UNSAFE_ENV: 'must-not-leak',
    };
    const exec = new NodeExecutionContext({
      platform: 'win32',
      env: sourceEnv,
      fileExists: (candidate) => candidate === providerPath,
    });
    const authCheckStatus = vi.fn(async (ctx: AgentAuthContext) => {
      const result = await ctx.exec(ctx.cli, ['status', 'hello world']);
      expect(result.stdout).toContain('/e:ON /v:OFF /d /c');
      expect(result.stdout).toContain('fake-agent.cmd');
      expect(result.stdout).toContain('hello world');
      expect(ctx.env).not.toHaveProperty('UNSAFE_ENV');
      return { kind: 'authenticated' as const };
    });
    const { runtime } = makeRuntime({
      authCheckStatus,
      exec,
      platform: 'win32',
      providerPath,
      sourceEnv,
    });

    await expect(runtime.refreshAuthStatus('claude')).resolves.toEqual(
      ok({ kind: 'authenticated' })
    );
    await runtime.dispose();
  });

  it('cancels login by releasing the managed PTY', async () => {
    const ptySpawner = makePtySpawner();
    const { runtime } = makeRuntime({ ptySpawner });
    await runtime.startLogin('claude', 'login');

    await expect(runtime.cancelLogin('claude')).resolves.toEqual(ok(undefined));

    expect(ptySpawner.processes[0]!.killCount).toBeGreaterThan(0);
    expect(runtime.loginOutputLog('claude')).toBeNull();
    expect(runtime.sendLoginInput('claude', 'code\n').success).toBe(false);
    await runtime.dispose();
  });

  it('restarts login for repeated starts on the same provider', async () => {
    const ptySpawner = makePtySpawner();
    const { runtime } = makeRuntime({ ptySpawner });

    await runtime.startLogin('claude', 'login');
    await runtime.startLogin('claude', 'login');

    expect(ptySpawner.processes).toHaveLength(2);
    expect(ptySpawner.processes[0]!.killCount).toBeGreaterThan(0);
    expect(ptySpawner.processes[1]!.killCount).toBe(0);
    await runtime.dispose();
  });

  it('ignores stale output and exit callbacks from a replaced login', async () => {
    const ptySpawner = makePtySpawner();
    const authCheckStatus = vi.fn(async () => ({ kind: 'unauthenticated' as const }));
    const { runtime } = makeRuntime({ authCheckStatus, ptySpawner });

    await runtime.startLogin('claude', 'login');
    const first = ptySpawner.processes[0];
    await runtime.startLogin('claude', 'login');
    const second = ptySpawner.processes[1];

    first?.emitData('Open https://example.com/old\n');
    expect((await runtime.loginOutputLog('claude')?.snapshot())?.data.text).toBe('');

    first?.emitExit({ exitCode: 0, signal: null });
    expect(second?.killCount).toBe(0);
    expect(runtime.sendLoginInput('claude', 'code\n')).toEqual(ok(undefined));
    expect(authCheckStatus).not.toHaveBeenCalled();

    second?.emitData('Open https://example.com/current\n');
    expect((await runtime.loginOutputLog('claude')?.snapshot())?.data.text).toBe(
      'Open https://example.com/current\n'
    );
    await runtime.dispose();
  });

  it('refreshes auth and releases login when the PTY exits', async () => {
    const ptySpawner = makePtySpawner();
    const authCheckStatus = vi.fn(async () => ({ kind: 'unauthenticated' as const }));
    const { runtime } = makeRuntime({ authCheckStatus, ptySpawner });
    await runtime.startLogin('claude', 'login');

    ptySpawner.processes[0]?.emitExit({ exitCode: 0, signal: null });

    await vi.waitFor(() => {
      expect(authCheckStatus).toHaveBeenCalled();
    });
    await vi.waitFor(() => {
      expect(runtime.sendLoginInput('claude', 'code\n').success).toBe(false);
    });
    await runtime.dispose();
  });

  it('keeps a running re-login across an authenticated probe until its exit is refreshed', async ({
    onTestFinished,
  }) => {
    const ptySpawner = makePtySpawner();
    const { runtime } = makeRuntime({
      ptySpawner,
      authCheckStatus: async () => ({ kind: 'authenticated' }),
    });
    onTestFinished(() => runtime.dispose());
    await runtime.refreshAuthStatus('claude');
    await runtime.startLogin('claude', 'login');
    const auth = () => runtime.install.getAuth('claude');
    await runtime.refreshAuthStatus('claude');
    expect(auth().login?.exit).toBeNull();
    const exit = { exitCode: 0, signal: null };
    ptySpawner.processes[0]!.emitExit(exit);
    expect(auth().login?.exit).toEqual(exit);
    await vi.waitFor(() =>
      expect(auth()).toEqual({ status: { kind: 'authenticated' }, login: null })
    );
  });

  it('deduplicates concurrent auth status refreshes', async () => {
    let resolveProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      resolveProbe = resolve;
    });
    const authCheckStatus = vi.fn(async () => {
      await probeGate;
      return { kind: 'authenticated' as const };
    });
    const { runtime } = makeRuntime({ authCheckStatus });

    const first = runtime.refreshAuthStatus('claude');
    const second = runtime.refreshAuthStatus('claude');

    await vi.waitFor(() => {
      expect(authCheckStatus).toHaveBeenCalledTimes(1);
    });
    resolveProbe();
    await expect(Promise.all([first, second])).resolves.toEqual([
      ok({ kind: 'authenticated' }),
      ok({ kind: 'authenticated' }),
    ]);
    await runtime.dispose();
  });

  it('keeps overlapping auth refreshes for different envs apart', async () => {
    const gates = new Map<string, () => void>();
    const authCheckStatus = vi.fn(async (ctx: AgentAuthContext) => {
      const root = ctx.env.CLAUDE_CONFIG_DIR ?? 'default';
      await new Promise<void>((resolve) => gates.set(root, resolve));
      return { kind: 'authenticated' as const, account: root };
    });
    const { runtime } = makeRuntime({ authCheckStatus });

    const a = runtime.refreshAuthStatus('claude', { CLAUDE_CONFIG_DIR: '/account-a' });
    const b = runtime.refreshAuthStatus('claude', { CLAUDE_CONFIG_DIR: '/account-b' });
    await vi.waitFor(() => expect(gates.size).toBe(2));
    gates.get('/account-b')?.();
    gates.get('/account-a')?.();

    await expect(a).resolves.toEqual(ok({ kind: 'authenticated', account: '/account-a' }));
    await expect(b).resolves.toEqual(ok({ kind: 'authenticated', account: '/account-b' }));
    expect(authCheckStatus).toHaveBeenCalledTimes(2);
    // The latest-started refresh owns the published status.
    expect(runtime.install.getAuth('claude').status).toEqual({
      kind: 'authenticated',
      account: '/account-b',
    });
    await runtime.dispose();
  });

  it('stops showing the previous account as soon as the env changes', async () => {
    let releaseB!: () => void;
    const authCheckStatus = vi.fn(async (ctx: AgentAuthContext) => {
      const root = ctx.env.CLAUDE_CONFIG_DIR;
      if (root === '/account-b') {
        await new Promise<void>((resolve) => (releaseB = resolve));
        return { kind: 'unauthenticated' as const };
      }
      return { kind: 'authenticated' as const, account: root ?? 'default' };
    });
    const { runtime } = makeRuntime({ authCheckStatus });

    await runtime.refreshAuthStatus('claude', { CLAUDE_CONFIG_DIR: '/account-a' });
    expect(runtime.install.getAuth('claude').status).toEqual({
      kind: 'authenticated',
      account: '/account-a',
    });

    const refreshB = runtime.refreshAuthStatus('claude', { CLAUDE_CONFIG_DIR: '/account-b' });
    await vi.waitFor(() => expect(authCheckStatus).toHaveBeenCalledTimes(2));
    expect(runtime.install.getAuth('claude').status).toEqual({ kind: 'unknown' });
    releaseB();
    await expect(refreshB).resolves.toEqual(ok({ kind: 'unauthenticated' }));
    expect(runtime.install.getAuth('claude').status).toEqual({ kind: 'unauthenticated' });

    // Removing the env probes the default account rather than reusing either cached status.
    await expect(runtime.refreshAuthStatus('claude')).resolves.toEqual(
      ok({ kind: 'authenticated', account: 'default' })
    );
    await runtime.dispose();
  });

  it('publishes the newest request when refreshes for A, B and A again overlap', async () => {
    const gates = new Map<string, () => void>();
    const authCheckStatus = vi.fn(async (ctx: AgentAuthContext) => {
      const root = ctx.env.CLAUDE_CONFIG_DIR ?? 'default';
      await new Promise<void>((resolve) => gates.set(root, resolve));
      return { kind: 'authenticated' as const, account: root };
    });
    const { runtime } = makeRuntime({ authCheckStatus });
    const envA = { CLAUDE_CONFIG_DIR: '/account-a' };

    const first = runtime.refreshAuthStatus('claude', envA);
    const b = runtime.refreshAuthStatus('claude', { CLAUDE_CONFIG_DIR: '/account-b' });
    await vi.waitFor(() => expect(gates.size).toBe(2));
    const again = runtime.refreshAuthStatus('claude', envA);
    gates.get('/account-a')?.();
    gates.get('/account-b')?.();
    await Promise.all([first, b, again]);

    expect(runtime.install.getAuth('claude').status).toEqual({
      kind: 'authenticated',
      account: '/account-a',
    });
    await runtime.dispose();
  });

  it('does not show the previous env status while a login under a new env starts', async () => {
    const ptySpawner = makePtySpawner();
    const authCheckStatus = vi.fn(async (ctx: AgentAuthContext) =>
      ctx.env.CLAUDE_CONFIG_DIR
        ? { kind: 'unauthenticated' as const }
        : { kind: 'authenticated' as const, account: 'personal' }
    );
    const { runtime } = makeRuntime({ ptySpawner, authCheckStatus });
    await runtime.refreshAuthStatus('claude');
    expect(runtime.install.getAuth('claude').status.kind).toBe('authenticated');

    const env = { CLAUDE_CONFIG_DIR: '/tmp/claude-alt' };
    await expect(runtime.startLogin('claude', 'login', undefined, env)).resolves.toEqual(
      ok(undefined)
    );

    // The sign-in modal closes on `authenticated`; the new env's login must not start there.
    const state = runtime.install.getAuth('claude');
    expect(state.login).not.toBeNull();
    expect(state.status).toEqual({ kind: 'unknown' });
    await runtime.dispose();
  });

  it('invalidates auth status without probing, and the next read probes once', async () => {
    const authCheckStatus = vi.fn(async (ctx: AgentAuthContext) => ({
      kind: 'authenticated' as const,
      account: ctx.env.CLAUDE_CONFIG_DIR ?? 'default',
    }));
    const { runtime } = makeRuntime({ authCheckStatus });
    const env = { CLAUDE_CONFIG_DIR: '/account-b' };
    await runtime.refreshAuthStatus('claude');
    expect(authCheckStatus).toHaveBeenCalledTimes(1);

    expect(runtime.invalidateAuthStatus('claude')).toEqual(ok(undefined));
    expect(authCheckStatus).toHaveBeenCalledTimes(1);
    expect(runtime.install.getAuth('claude').status).toEqual({ kind: 'unknown' });

    // A plain read (no refresh) under the same env no longer hits the cache from before.
    await runtime.auth.getStatus('claude');
    expect(authCheckStatus).toHaveBeenCalledTimes(2);
    await expect(runtime.auth.getStatus('claude', { env })).resolves.toEqual({
      kind: 'authenticated',
      account: '/account-b',
    });
    await runtime.dispose();
  });

  it('keeps one auth status entry per provider and lets earlier envs be collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    const authCheckStatus = vi.fn(async (_ctx: AgentAuthContext) => ({
      kind: 'authenticated' as const,
    }));
    const { runtime } = makeRuntime({ authCheckStatus });
    const envs: Array<WeakRef<object>> = [];
    const probeUnder = async (i: number) => {
      const env = { CLAUDE_CONFIG_DIR: `/account-${i}`, ANTHROPIC_API_KEY: `zz-secret-${i}` };
      envs.push(new WeakRef(env));
      await runtime.refreshAuthStatus('claude', env);
    };

    for (let i = 0; i < 5; i++) {
      runtime.invalidateAuthStatus('claude');
      await probeUnder(i);
    }

    expect(authCheckStatus).toHaveBeenCalledTimes(5);
    const auth = runtime.auth as unknown as { statusEntries: Map<string, Map<string, unknown>> };
    expect(auth.statusEntries.get('claude')?.size).toBe(1);
    for (let round = 0; round < 3; round++) {
      await settle();
      gc();
    }
    // No earlier env (credentials included) is still referenced by the auth manager or its cache.
    expect(envs.slice(0, 4).map((ref) => ref.deref())).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    await runtime.dispose();
  });

  it('starts login with the env it was given and refreshes auth under it on exit', async () => {
    const ptySpawner = makePtySpawner();
    const authCheckStatus = vi.fn(async (_ctx: AgentAuthContext) => ({
      kind: 'authenticated' as const,
    }));
    const { runtime } = makeRuntime({ ptySpawner, authCheckStatus });
    const env = { CLAUDE_CONFIG_DIR: '/tmp/claude-alt' };

    await expect(runtime.startLogin('claude', 'login', undefined, env)).resolves.toEqual(
      ok(undefined)
    );
    expect(ptySpawner.specs[0]?.env).toMatchObject(env);
    ptySpawner.processes[0]?.emitExit({ exitCode: 0, signal: null });

    await vi.waitFor(() => expect(authCheckStatus).toHaveBeenCalled());
    expect(authCheckStatus.mock.calls[0]?.[0].env.CLAUDE_CONFIG_DIR).toBe('/tmp/claude-alt');
    await runtime.dispose();
  });

  describe('login PTY locale', () => {
    async function loginEnv(
      platform: NodeJS.Platform,
      inherited: Record<string, string>,
      explicit?: Record<string, string>
    ) {
      const ptySpawner = makePtySpawner();
      const { runtime } = makeRuntime({
        ptySpawner,
        platform,
        sourceEnv: { PATH: '/bin', HOME: '/home/ada', ...inherited },
      });
      expect(await runtime.startLogin('claude', 'login', undefined, explicit)).toEqual(
        ok(undefined)
      );
      await runtime.dispose();
      return ptySpawner.specs[0]!.env;
    }

    // The agent env allowlist passes LANG on, but not LC_ALL or LC_CTYPE.
    it.each<[NodeJS.Platform, Record<string, string>, string | undefined]>([
      ['linux', {}, 'C.UTF-8'],
      ['linux', { LANG: '' }, 'C.UTF-8'],
      ['linux', { LANG: 'C' }, 'C.UTF-8'],
      ['linux', { LC_ALL: 'C' }, 'C.UTF-8'],
      ['linux', { LC_CTYPE: 'POSIX' }, 'C.UTF-8'],
      ['linux', { LANG: 'fr_FR.UTF-8' }, 'fr_FR.UTF-8'],
      ['darwin', {}, 'en_US.UTF-8'],
      ['darwin', { LANG: 'C' }, 'en_US.UTF-8'],
      ['darwin', { LANG: 'fr_FR.UTF-8' }, 'fr_FR.UTF-8'],
      ['win32', {}, undefined],
      ['win32', { LANG: 'C' }, 'C'],
    ])('on %s with an inherited %j uses LANG=%s', async (platform, inherited, expected) => {
      const env = await loginEnv(platform, inherited);
      expect(env.LANG).toBe(expected);
      expect(env).not.toHaveProperty('LC_ALL');
      expect(env).not.toHaveProperty('LC_CTYPE');
    });

    it.each<[NodeJS.Platform, Record<string, string>]>([
      ['linux', { LANG: 'C' }],
      ['linux', { LC_ALL: 'C' }],
      ['linux', { LC_CTYPE: 'POSIX' }],
      ['darwin', { LC_CTYPE: 'UTF-8' }],
    ])('on %s keeps %j from the env it was given', async (platform, explicit) => {
      expect(await loginEnv(platform, { LANG: 'POSIX' }, explicit)).toMatchObject(explicit);
    });

    it('applies the fallback next to an explicit variable that is not a locale', async () => {
      const explicit = { CLAUDE_CONFIG_DIR: '/tmp/claude-alt' };
      expect(await loginEnv('linux', { LANG: 'C' }, explicit)).toMatchObject({
        ...explicit,
        LANG: 'C.UTF-8',
      });
    });

    it('lets the env it was given win whatever the name casing on Windows', async () => {
      const env = await loginEnv('win32', { LANG: 'C' }, { lang: 'fr_FR', My_Var: 'explicit' });
      expect(env).toMatchObject({ LANG: 'fr_FR', My_Var: 'explicit' });
      expect(env).not.toHaveProperty('lang');
    });
  });

  it('does not let stale auth probes overwrite newer status updates', async () => {
    let resolveProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      resolveProbe = resolve;
    });
    const authCheckStatus = vi.fn(async () => {
      await probeGate;
      return { kind: 'authenticated' as const };
    });
    const { runtime } = makeRuntime({ authCheckStatus });
    const refresh = runtime.auth.getStatus('claude', { refresh: true });
    await vi.waitFor(() => {
      expect(authCheckStatus).toHaveBeenCalledTimes(1);
    });
    expect(runtime.invalidateAuthStatus('claude')).toEqual(ok(undefined));
    resolveProbe();

    await expect(refresh).resolves.toEqual({ kind: 'authenticated' });
    expect(runtime.install.getAuth('claude').status).toEqual({ kind: 'unknown' });
    await runtime.dispose();
  });
});

function makeRuntime(
  options: {
    authCheckStatus?: (ctx: AgentAuthContext) => Promise<AgentAuthStatus>;
    ptySpawner?: FakePtySpawner;
    platform?: NodeJS.Platform;
    providerPath?: string;
    exec?: IExecutionContext;
    sourceEnv?: Record<string, string>;
    mcp?: NonNullable<CLIAgentPluginProvider['behavior']['mcp']>;
  } = {}
) {
  const exec = options.exec ?? new FakeExecutionContext();
  const fs = new MemoryPluginFs();
  const mcpServers: McpServerRegistration[] = [];
  const registry = createPluginRegistry<CLIAgentPluginProvider>();
  registry.register({
    metadata: {
      id: 'claude',
      name: 'Claude Code',
      description: 'Test provider',
      websiteUrl: 'https://example.com',
    },
    capabilities: {
      acp: { kind: 'none' },
      auth: {
        kind: 'supported',
        methods: [{ kind: 'cli-login', id: 'login', name: 'Login', args: [] }],
      },
      autoApprove: { kind: 'none' },
      effort: { kind: 'none' },
      hooks: { kind: 'none' },
      hostDependency: {
        binaryNames: ['fake-agent'],
        skipVersionProbe: true,
        installCommands: {},
        updates: { kind: 'none' },
      },
      mcp: { kind: 'supported', supportsHttp: true },
      models: { kind: 'none' },
      plugins: { kind: 'none' },
      prompt: { kind: 'none' },
      sessions: { kind: 'none' },
      trust: { kind: 'none' },
    },
    assets: {},
    validate: () => [],
    behavior: {
      auth: {
        checkStatus: options.authCheckStatus ?? vi.fn(async () => ({ kind: 'unknown' as const })),
      },
      mcp: options.mcp ?? {
        readServers: vi.fn(async () => [...mcpServers]),
        writeServers: vi.fn(async (_pluginFs, servers) => {
          mcpServers.splice(0, mcpServers.length, ...servers);
        }),
        removeServer: vi.fn(async (_pluginFs, name) => {
          const index = mcpServers.findIndex((server) => server.name === name);
          if (index >= 0) mcpServers.splice(index, 1);
        }),
      },
    },
  } as unknown as CLIAgentPluginProvider);
  const scope = createScope({ label: 'test-agent-config', logger: noopLogger });
  const agentHost = new AgentPluginHost({
    scope,
    registry,
    exec,
    dependencies: {
      resolve: async (id) => ({
        success: true,
        data: {
          id,
          command: 'fake-agent',
          path: options.providerPath ?? '/opt/fake-agent',
          realpath: options.providerPath ?? '/opt/fake-agent',
          source: { kind: 'auto' },
        },
      }),
    },
    fs,
    env: async () =>
      options.sourceEnv ?? {
        PATH: options.platform === 'win32' ? 'C:\\Program Files\\npm' : '/bin',
        HOME: '/home/ada',
        USER: 'ada',
        SHELL: '/bin/zsh',
        ...(options.platform === 'win32' ? { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } : {}),
        ANTHROPIC_API_KEY: 'secret',
        UNSAFE_ENV: 'nope',
      },
    homeDir: '/home/ada',
    platform: options.platform === 'win32' ? 'windows' : undefined,
  });

  return {
    exec,
    fs,
    runtime: new AgentConfigRuntime({
      scope,
      agentHost,
      ptySpawner: options.ptySpawner ?? makePtySpawner(),
      logger: noopLogger,
      platform: options.platform,
    }),
  };
}
