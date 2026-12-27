import { createScope } from '@emdash/shared/concurrency';
import { noopLogger } from '@emdash/shared/logger';
import { createManualClock, deferred, waitFor } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import type { IExecutionContext } from '#primitives/exec/api';
import { LOCAL_HOST_REF } from '#primitives/host/api';
import {
  hostFileRef,
  parseAbsolute,
  resourceKeyFromFileRef,
  type HostFileRef,
} from '#primitives/path/api';
import type {
  ResolvedShellProfile,
  ShellFallbackEvent,
  TerminalShellAvailability,
  TerminalShellId,
  TerminalShellResolver,
} from '#primitives/terminal-shell/api';
import { terminalSessionListSchema, type TerminalSessionState } from '#runtimes/terminals/api';
import {
  makeLegacyTmuxSessionName,
  makeTmuxSessionName,
  TMUX_COMMAND_TIMEOUT_MS,
} from '#services/pty/api';
import { FakePtyProcess, FakePtySpawner } from '#services/pty/testing';
import {
  expectNoSessionResidue,
  mapContainer,
  type LeakCheckContainer,
} from '#services/session-lifecycle/node/testing';
import { TerminalsRuntime, TMUX_LAUNCH_TIMEOUT_MS } from './runtime';

function posixShellProfile(overrides: Partial<ResolvedShellProfile> = {}): ResolvedShellProfile {
  return {
    id: 'zsh',
    resolvedShellId: 'zsh',
    resolvedFromSystem: false,
    executable: '/usr/bin/zsh',
    available: true,
    family: 'posix',
    interactiveArgs: ['-il'],
    commandArgs: ['-lc'],
    ...overrides,
  };
}

class FakeShellResolver implements TerminalShellResolver {
  readonly resolveCalls: TerminalShellId[] = [];

  constructor(
    private readonly options: {
      profile?: ResolvedShellProfile;
      availability?: TerminalShellAvailability[];
      fallback?: ShellFallbackEvent;
      availabilityError?: Error;
    } = {}
  ) {}

  async resolveWithSystemFallback(input: {
    intent: TerminalShellId;
    onFallback?: (event: ShellFallbackEvent) => void;
  }): Promise<ResolvedShellProfile> {
    this.resolveCalls.push(input.intent);
    if (this.options.fallback) input.onFallback?.(this.options.fallback);
    return this.options.profile ?? posixShellProfile();
  }

  async getAvailability(): Promise<TerminalShellAvailability[]> {
    if (this.options.availabilityError) throw this.options.availabilityError;
    return this.options.availability ?? [];
  }
}

describe('TerminalsRuntime', () => {
  it('does not create a shell after the runtime scope closes during startup', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals-start-after-dispose' });
    const entered = deferred<void>();
    const release = deferred<void>();
    const runtime = new TerminalsRuntime({
      spawner,
      scope,
      userEnv: async () => {
        entered.resolve();
        await release.promise;
        return testUserEnv();
      },
    });
    const key = { workspace: testWorkspace(), id: 'terminal-1' };

    const starting = runtime.start({ key, spec: { cwd: '/repo', env: {} } });
    await entered.promise;
    const disposing = scope.dispose();
    release.resolve();
    await disposing;

    await expect(starting).resolves.toMatchObject({ success: false });
    expect(spawner.processes).toHaveLength(0);
  });

  it('kills a terminal whose start is still waiting for the user environment', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals-kill-during-start' });
    const entered = deferred<void>();
    const release = deferred<void>();
    const runtime = new TerminalsRuntime({
      spawner,
      scope,
      userEnv: async () => {
        entered.resolve();
        await release.promise;
        return testUserEnv();
      },
    });
    const key = { workspace: testWorkspace(), id: 'terminal-1' };

    const starting = runtime.start({ key, spec: { cwd: '/repo', env: {} } });
    await entered.promise;
    const killing = runtime.kill(key);
    release.resolve();

    await expect(starting).resolves.toMatchObject({ success: true });
    await expect(killing).resolves.toMatchObject({ success: true });
    expect(spawner.processes).toHaveLength(1);
    expect(spawner.processes[0]!.killCount).toBe(1);
    expect(runtime.sendInput(key, 'still alive?')).toMatchObject({
      success: false,
      error: { type: 'not-found' },
    });
  });

  it('kills a terminal whose start has not registered its session yet', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals-kill-before-registration' });
    const runtime = new TerminalsRuntime({ spawner, scope, userEnv: async () => testUserEnv() });
    const key = { workspace: testWorkspace(), id: 'terminal-1' };

    const starting = runtime.start({ key, spec: { cwd: '/repo', env: {} } });
    const killing = runtime.kill(key);

    await expect(starting).resolves.toMatchObject({ success: true });
    await expect(killing).resolves.toMatchObject({ success: true });
    expect(spawner.processes).toHaveLength(1);
    expect(spawner.processes[0]!.killCount).toBe(1);
    expect(await sessions(runtime)).toEqual({});
    await scope.dispose();
  });

  describe.skipIf(process.platform === 'win32')('tmux session teardown', () => {
    function tmuxHarness(
      options: {
        spawner?: FakePtySpawner;
        clock?: ReturnType<typeof createManualClock>;
        userEnv?: () => Promise<Record<string, string>>;
      } = {}
    ) {
      const tmux = fakeTmuxServer();
      const spawner = options.spawner ?? new FakePtySpawner();
      const scope = createScope({ label: 'test-terminals-tmux-teardown' });
      const logger = { ...noopLogger, warn: vi.fn() };
      const runtime = new TerminalsRuntime({
        spawner,
        scope,
        logger,
        userEnv: options.userEnv ?? (async () => testUserEnv()),
        createExecutionContext: () => tmux.exec,
        ...(options.clock ? { clock: options.clock } : {}),
      });
      const workspace = testWorkspace();
      const key = { workspace, id: 'terminal-1' };
      const sessionName = makeTmuxSessionName(`${workspaceKey(workspace)}:terminal-1`, 'repo');
      const start = () => runtime.start({ key, spec: { cwd: '/repo', env: {}, tmux: true } });
      return { tmux, spawner, scope, logger, runtime, key, sessionName, start };
    }

    it('waits for a starting tmux client to attach before it ends the session', async () => {
      const { tmux, spawner, scope, runtime, key, sessionName, start } = tmuxHarness();
      await start();
      const client = spawner.processes[0]!;

      // The launcher has not created the session yet: looking for it now finds nothing.
      const killing = runtime.kill(key);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(tmux.listCount()).toBe(1);
      expect(client.killCount).toBe(0);

      tmux.sessions.add(sessionName);
      client.emitData('attached');

      await expect(killing).resolves.toMatchObject({ success: true });
      expect(tmux.killed).toEqual([sessionName]);
      expect(tmux.sessions.size).toBe(0);
      expect(client.killCount).toBe(1);
      expectNoSessionResidue(`${workspaceKey(key.workspace)}:${key.id}`, leakContainers(runtime));
      await scope.dispose();
    });

    it('ends the session of a tmux client that exited before it attached', async () => {
      const { tmux, spawner, scope, runtime, key, sessionName, start } = tmuxHarness();
      await start();

      const killing = runtime.kill(key);
      tmux.sessions.add(sessionName);
      spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });

      await expect(killing).resolves.toMatchObject({ success: true });
      expect(tmux.killed).toEqual([sessionName]);
      await scope.dispose();
    });

    it('stops waiting for a tmux client that never attaches', async () => {
      const clock = createManualClock(0);
      const { tmux, spawner, scope, logger, runtime, key, sessionName, start } = tmuxHarness({
        clock,
      });
      await start();
      tmux.sessions.add(sessionName);

      const killing = runtime.kill(key);
      // The kill starts its wait a few turns after it is requested.
      await new Promise((resolve) => setImmediate(resolve));
      expect(spawner.processes[0]!.killCount).toBe(0);
      await clock.advanceBy(TMUX_LAUNCH_TIMEOUT_MS);

      await expect(killing).resolves.toMatchObject({ success: true });
      expect(tmux.killed).toEqual([sessionName]);
      expect(spawner.processes[0]!.killCount).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(
        'terminals: tmux client did not attach before its terminal was killed',
        expect.anything()
      );
      await scope.dispose();
    });

    it('does not wait for a tmux client that has attached', async () => {
      const clock = createManualClock(0);
      const { tmux, spawner, scope, runtime, key, sessionName, start } = tmuxHarness({ clock });
      await start();
      tmux.sessions.add(sessionName);
      spawner.processes[0]!.emitData('attached');

      // The manual clock never advances, so a kill that waited would not settle.
      await expect(runtime.kill(key)).resolves.toMatchObject({ success: true });
      expect(tmux.killed).toEqual([sessionName]);
      await scope.dispose();
    });

    it('ends the tmux session of a terminal whose start failed while the kill waited', async () => {
      const spawner = new FakePtySpawner();
      spawner.failWith = new Error('spawn failed');
      const entered = deferred<void>();
      const release = deferred<void>();
      const { tmux, scope, runtime, key, sessionName, start } = tmuxHarness({
        spawner,
        userEnv: async () => {
          entered.resolve();
          await release.promise;
          return testUserEnv();
        },
      });
      // Left by an earlier run of the app, which detaches without ending the session.
      tmux.sessions.add(sessionName);

      const starting = start();
      await entered.promise;
      const killing = runtime.kill(key);
      release.resolve();

      await expect(starting).resolves.toMatchObject({ success: false });
      await expect(killing).resolves.toMatchObject({ success: true });
      expect(tmux.killed).toEqual([sessionName]);
      await scope.dispose();
    });

    it('keeps the tmux session of a terminal whose start fails', async () => {
      const spawner = new FakePtySpawner();
      spawner.failWith = new Error('spawn failed');
      const { tmux, scope, sessionName, start } = tmuxHarness({ spawner });
      tmux.sessions.add(sessionName);

      await expect(start()).resolves.toMatchObject({ success: false });

      expect(tmux.killed).toEqual([]);
      await scope.dispose();
    });

    it.each(['attached', 'starting'])(
      'keeps the tmux session when the runtime closes with the client %s',
      async (state) => {
        const { tmux, spawner, scope, sessionName, start } = tmuxHarness();
        await start();
        tmux.sessions.add(sessionName);
        if (state === 'attached') spawner.processes[0]!.emitData('attached');

        await scope.dispose();

        expect(spawner.processes[0]!.killCount).toBe(1);
        expect(tmux.killed).toEqual([]);
        expect([...tmux.sessions]).toEqual([sessionName]);
      }
    );

    it('attaches a restarted terminal to the session its client left', async () => {
      const { tmux, spawner, scope, runtime, key, sessionName, start } = tmuxHarness();
      await start();
      tmux.sessions.add(sessionName);
      spawner.processes[0]!.emitData('attached');
      // A detach ends the client, not the session.
      spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });

      await expect(start()).resolves.toMatchObject({ success: true });

      expect(spawner.processes).toHaveLength(2);
      expect(tmux.killed).toEqual([]);
      spawner.processes[1]!.emitData('attached');
      await expect(runtime.kill(key)).resolves.toMatchObject({ success: true });
      expect(tmux.killed).toEqual([sessionName]);
      await scope.dispose();
    });
  });

  it('builds PTY env from the injected user env, not the worker process env', async () => {
    const previousElectronRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.env.NODE_ENV = 'production';

    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals-env-boundary' });
    const runtime = new TerminalsRuntime({
      spawner,
      scope,
      userEnv: async () => ({
        HOME: '/home/test',
        PATH: '/usr/bin',
        SHELL: '/bin/sh',
        USER_VALUE: 'kept',
      }),
    });

    try {
      await runtime.start({
        key: { workspace: testWorkspace(), id: 'terminal-1' },
        spec: { cwd: '/repo', env: { EMDASH_TASK_ID: 'task-1' } },
      });

      expect(spawner.specs[0]!.env).toMatchObject({
        USER_VALUE: 'kept',
        EMDASH_TASK_ID: 'task-1',
      });
      expect(spawner.specs[0]!.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
      expect(spawner.specs[0]!.env?.NODE_ENV).toBeUndefined();
    } finally {
      runtime.dispose();
      await scope.dispose();
      if (previousElectronRunAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = previousElectronRunAsNode;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('defaults FORCE_HYPERLINK under host env and spec overrides', async () => {
    let userEnv: Record<string, string> = { PATH: '/usr/bin' };
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals-hyperlink-default' });
    const runtime = new TerminalsRuntime({
      spawner,
      scope,
      userEnv: async () => userEnv,
    });

    try {
      await runtime.start({
        key: { workspace: testWorkspace(), id: 'terminal-default' },
        spec: { cwd: '/repo', env: {} },
      });
      userEnv = { PATH: '/usr/bin', FORCE_HYPERLINK: '0' };
      await runtime.start({
        key: { workspace: testWorkspace(), id: 'terminal-host-opt-out' },
        spec: { cwd: '/repo', env: {} },
      });
      await runtime.start({
        key: { workspace: testWorkspace(), id: 'terminal-spec-override' },
        spec: { cwd: '/repo', env: { FORCE_HYPERLINK: '1' } },
      });

      expect(spawner.specs.map((spec) => spec.env?.FORCE_HYPERLINK)).toEqual(['1', '0', '1']);
    } finally {
      runtime.dispose();
      await scope.dispose();
    }
  });

  it('does not duplicate a terminal scope for Windows casing variants', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals-windows-identity' });
    const runtime = new TerminalsRuntime({
      spawner,
      scope,
      userEnv: async () => testUserEnv(),
      createShellResolver: () => new FakeShellResolver(),
    });
    const upper = parseAbsolute('C:\\Repo', { profile: { style: 'win32' } });
    const lower = parseAbsolute('c:\\repo', { profile: { style: 'win32' } });
    expect(upper.success && lower.success).toBe(true);
    if (!upper.success || !lower.success) return;

    try {
      await runtime.start({
        key: { workspace: hostFileRef(LOCAL_HOST_REF, upper.data), id: 'terminal-1' },
        spec: { cwd: '/repo', env: {} },
      });
      await runtime.start({
        key: { workspace: hostFileRef(LOCAL_HOST_REF, lower.data), id: 'terminal-1' },
        spec: { cwd: '/repo', env: {} },
      });

      expect(spawner.processes).toHaveLength(1);
      expect(Object.keys(await sessions(runtime))).toHaveLength(1);
    } finally {
      runtime.dispose();
      await scope.dispose();
    }
  });

  it('loads the current user env for each newly started terminal', async () => {
    let userEnv = { PATH: '/tools/old', USER_VALUE: 'before-refresh' };
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals-env-refresh' });
    const runtime = new TerminalsRuntime({
      spawner,
      scope,
      userEnv: async () => userEnv,
    });

    try {
      await runtime.start({
        key: { workspace: testWorkspace(), id: 'terminal-before-refresh' },
        spec: { cwd: '/repo', env: {} },
      });

      userEnv = { PATH: '/tools/new', USER_VALUE: 'after-refresh' };
      await runtime.start({
        key: { workspace: testWorkspace(), id: 'terminal-after-refresh' },
        spec: { cwd: '/repo', env: {} },
      });

      expect(spawner.specs[0]!.env).toMatchObject({
        PATH: '/tools/old',
        USER_VALUE: 'before-refresh',
      });
      expect(spawner.specs[1]!.env).toMatchObject({
        PATH: '/tools/new',
        USER_VALUE: 'after-refresh',
      });
    } finally {
      runtime.dispose();
      await scope.dispose();
    }
  });

  it('publishes detected dev servers and prunes them when the session exits', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      scope,
      clock: createManualClock(1000),
      portProbe: async () => true,
    });
    const workspace = testWorkspace();
    await runtime.start({
      key: { workspace, id: 'terminal-1' },
      spec: { cwd: '/repo', env: {} },
    });
    await waitFor(() => spawner.processes.length === 1);

    spawner.processes[0]!.emitData('ready at http://[::1]:5173/app\n');

    await waitFor(async () => Object.keys(await devServers(runtime)).length === 1);
    expect(await devServers(runtime)).toEqual({
      [`${workspaceKey(workspace)}:terminal-1:http::5173`]: {
        key: { workspace, id: 'terminal-1' },
        protocol: 'http:',
        host: '::1',
        port: 5173,
        urlPath: '/app',
        detectedAt: 1000,
      },
    });

    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
    await waitFor(async () => Object.keys(await devServers(runtime)).length === 0);
    await scope.dispose();
  });

  it('retains exited terminals with scrollback instead of evicting them', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({ spawner, userEnv: async () => testUserEnv(), scope });
    const workspace = testWorkspace();
    const key = { workspace, id: 'terminal-1' };
    const sessionKey = `${workspaceKey(workspace)}:terminal-1`;
    await runtime.start({ key, spec: { cwd: '/repo', env: {} } });
    spawner.processes[0]!.emitData('scrollback line\n');

    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });

    const list = await sessions(runtime);
    expect(list[sessionKey]).toMatchObject({ status: 'exited', exit: { exitCode: 0 } });
    const snapshot = await runtime.outputLog(key).snapshot();
    expect(JSON.stringify(snapshot)).toContain('scrollback line');
    await scope.dispose();
  });

  it.each([2, -1])(
    'publishes a valid list before and after a connect failure (%i)',
    async (exitCode) => {
      const proc = new FakePtyProcess(0);
      const scope = createScope({ label: 'test-terminals-pending-pid' });
      const runtime = new TerminalsRuntime({
        spawner: { spawn: () => proc },
        userEnv: async () => testUserEnv(),
        scope,
      });
      const key = { workspace: testWorkspace(), id: 'terminal-1' };
      const sessionKey = `${workspaceKey(key.workspace)}:${key.id}`;
      try {
        await runtime.start({ key, spec: { cwd: '/repo', env: {} } });
        const started = terminalSessionListSchema.parse(await sessions(runtime));
        expect(started[sessionKey]?.status).toBe('running');
        expect(started[sessionKey]?.pid).toBeUndefined();
        proc.emitExit({ exitCode, signal: null });
        const ended = terminalSessionListSchema.parse(await sessions(runtime));
        expect(ended[sessionKey]).toMatchObject({ status: 'exited', exit: { exitCode } });
      } finally {
        runtime.dispose();
        await scope.dispose();
      }
    }
  );

  it('kill evicts the session: list entry removed and no per-key map holds the key', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({ spawner, userEnv: async () => testUserEnv(), scope });
    const workspace = testWorkspace();
    const key = { workspace, id: 'terminal-1' };
    const sessionKey = `${workspaceKey(workspace)}:terminal-1`;
    await runtime.start({ key, spec: { cwd: '/repo', env: {} } });
    spawner.processes[0]!.emitData('output\n');

    const result = await runtime.kill(key);

    expect(result.success).toBe(true);
    expect(spawner.processes[0]!.isExited).toBe(true);
    expect(await sessions(runtime)).toEqual({});
    expectNoSessionResidue(sessionKey, leakContainers(runtime));
    await scope.dispose();
  });

  it('keeps a restarted terminal running when the retired PTY exits late', async () => {
    const spawner = new FakePtySpawner({ exitOnKill: false });
    const scope = createScope({ label: 'test-terminals-late-exit' });
    const runtime = new TerminalsRuntime({ spawner, userEnv: async () => testUserEnv(), scope });
    const workspace = testWorkspace();
    const key = { workspace, id: 'terminal-1' };
    const sessionKey = `${workspaceKey(workspace)}:terminal-1`;

    try {
      await runtime.start({ key, spec: { cwd: '/repo', env: {} } });
      await runtime.kill(key);
      await runtime.start({ key, spec: { cwd: '/repo', env: {} } });
      expect((await sessions(runtime))[sessionKey]).toMatchObject({ status: 'running', pid: 2 });

      spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });

      expect((await sessions(runtime))[sessionKey]).toMatchObject({ status: 'running', pid: 2 });
    } finally {
      runtime.dispose();
      await scope.dispose();
    }
  });

  it('kill also evicts a retained exited terminal', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({ spawner, userEnv: async () => testUserEnv(), scope });
    const workspace = testWorkspace();
    const key = { workspace, id: 'terminal-1' };
    const sessionKey = `${workspaceKey(workspace)}:terminal-1`;
    await runtime.start({ key, spec: { cwd: '/repo', env: {} } });
    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
    expect((await sessions(runtime))[sessionKey]).toBeDefined();

    const result = await runtime.kill(key);

    expect(result.success).toBe(true);
    expect(await sessions(runtime)).toEqual({});
    expectNoSessionResidue(sessionKey, leakContainers(runtime));
    await scope.dispose();
  });

  it('kill on an unknown terminal returns not-found', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({ spawner, userEnv: async () => testUserEnv(), scope });

    const result = await runtime.kill({ workspace: testWorkspace(), id: 'missing' });

    expect(result).toMatchObject({ success: false, error: { type: 'not-found' } });
    await scope.dispose();
  });

  it('restarting an exited terminal evicts the old entry, then creates a fresh one', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({ spawner, userEnv: async () => testUserEnv(), scope });
    const workspace = testWorkspace();
    const key = { workspace, id: 'terminal-1' };
    const sessionKey = `${workspaceKey(workspace)}:terminal-1`;
    await runtime.start({ key, spec: { cwd: '/repo', env: {} } });
    spawner.processes[0]!.emitData('first run\n');
    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
    const firstLog = await runtime.outputLog(key).snapshot();
    expect(JSON.stringify(firstLog)).toContain('first run');

    await runtime.start({ key, spec: { cwd: '/repo', env: {} } });

    expect(spawner.processes).toHaveLength(2);
    const entry = (await sessions(runtime))[sessionKey];
    expect(entry).toMatchObject({ status: 'running', startCount: 2 });
    // The eviction replaced the log source: scrollback starts fresh.
    const secondLog = await runtime.outputLog(key).snapshot();
    expect(JSON.stringify(secondLog)).not.toContain('first run');
    await scope.dispose();
  });

  describe('git credential channels', () => {
    function credentialHarness(
      spawner = new FakePtySpawner(),
      options: { tmux?: boolean; userEnv?: () => Promise<Record<string, string>> } = {}
    ) {
      const scope = createScope({ label: 'test-terminals-credentials' });
      const released: string[] = [];
      const runtime = new TerminalsRuntime({
        spawner,
        scope,
        userEnv: options.userEnv ?? (async () => testUserEnv()),
        ...(options.tmux ? { createExecutionContext: () => fakeExec() } : {}),
        releaseGitCredentialChannel: async (nonce) => {
          released.push(nonce);
        },
      });
      const key = { workspace: testWorkspace(), id: 'terminal-1' };
      const start = (nonce: string) =>
        runtime.start({
          key,
          spec: {
            cwd: '/repo',
            env: {},
            tmux: options.tmux,
            gitCredentials: {
              mode: 'effective-account',
              channel: { port: 4000, nonce },
              hosts: ['github.com'],
            },
          },
        });
      return { spawner, scope, runtime, released, key, start };
    }

    it('keeps a live shell on its channel when a hydrate hands it in again', async () => {
      const { spawner, scope, released, start } = credentialHarness();
      await start('channel-1');

      await start('channel-1');

      expect(spawner.processes).toHaveLength(1);
      expect(spawner.specs[0]!.env?.EMDASH_GIT_CREDENTIAL_NONCE).toBe('channel-1');
      expect(released).toEqual([]);
      await scope.dispose();
    });

    it('releases a channel handed to a live shell that started with another', async () => {
      const { spawner, scope, released, start } = credentialHarness();
      await start('channel-1');

      await start('channel-2');

      expect(spawner.processes).toHaveLength(1);
      expect(released).toEqual(['channel-2']);
      await scope.dispose();
    });

    it('releases the channel when the shell exits, and holds the new one on restart', async () => {
      const { spawner, scope, released, start } = credentialHarness();
      await start('channel-1');

      spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
      await waitFor(() => released.length === 1);
      await start('channel-2');

      expect(released).toEqual(['channel-1']);
      expect(spawner.specs[1]!.env?.EMDASH_GIT_CREDENTIAL_NONCE).toBe('channel-2');
      await scope.dispose();
    });

    it('releases the channel when the terminal is killed', async () => {
      const { scope, runtime, released, key, start } = credentialHarness();
      await start('channel-1');

      await runtime.kill(key);

      expect(released).toEqual(['channel-1']);
      expectNoSessionResidue(`${workspaceKey(key.workspace)}:${key.id}`, leakContainers(runtime));
      await scope.dispose();
    });

    it("does not release a restarted shell's channel when the killed shell exits late", async () => {
      const { spawner, scope, runtime, released, key, start } = credentialHarness(
        new FakePtySpawner({ exitOnKill: false })
      );
      await start('channel-1');
      await runtime.kill(key);
      await start('channel-2');

      spawner.processes[0]!.emitExit({ exitCode: null, signal: 'SIGTERM' });
      await runtime.kill(key);

      expect(released).toEqual(['channel-1', 'channel-2']);
      await scope.dispose();
    });

    it('starts overlapping hydrates of one terminal once and keeps its channel', async () => {
      const envReady = deferred<void>();
      const { spawner, scope, released, start } = credentialHarness(new FakePtySpawner(), {
        userEnv: async () => {
          await envReady.promise;
          return testUserEnv();
        },
      });

      const first = start('channel-1');
      const second = start('channel-1');
      envReady.resolve();
      await Promise.all([first, second]);

      expect(spawner.processes).toHaveLength(1);
      expect(spawner.processes[0]!.isExited).toBe(false);
      expect(released).toEqual([]);
      await scope.dispose();
    });

    it('keeps the channel for a queued start when the start ahead of it fails', async () => {
      const envReady = deferred<void>();
      const spawner = new FakePtySpawner();
      const spawn = spawner.spawn.bind(spawner);
      let spawns = 0;
      spawner.spawn = (spec) => {
        spawns += 1;
        if (spawns === 1) throw new Error('spawn failed');
        return spawn(spec);
      };
      const { scope, runtime, released, key, start } = credentialHarness(spawner, {
        userEnv: async () => {
          await envReady.promise;
          return testUserEnv();
        },
      });

      const first = start('channel-1');
      const second = start('channel-1');
      envReady.resolve();
      const results = await Promise.all([first, second]);

      expect(results.map((result) => result.success)).toEqual([false, true]);
      expect(released).toEqual([]);
      await runtime.kill(key);
      expect(released).toEqual(['channel-1']);
      await scope.dispose();
    });

    it.skipIf(process.platform === 'win32')(
      'keeps a tmux session on its channel when the client exits and reattaches',
      async () => {
        const { spawner, scope, runtime, released, key, start } = credentialHarness(
          new FakePtySpawner(),
          { tmux: true }
        );
        await start('channel-1');

        // A detach ends the client, not the shell running inside tmux.
        spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
        await start('channel-1');
        expect(spawner.processes).toHaveLength(2);
        expect(released).toEqual([]);
        spawner.processes[1]!.emitData('attached');

        await runtime.kill(key);
        expect(released).toEqual(['channel-1']);
        await scope.dispose();
      }
    );

    it('releases the channel of a shell that fails to start', async () => {
      const spawner = new FakePtySpawner();
      spawner.failWith = new Error('spawn failed');
      const { scope, released, start } = credentialHarness(spawner);

      const result = await start('channel-1');

      expect(result.success).toBe(false);
      expect(released).toEqual(['channel-1']);
      await scope.dispose();
    });
  });

  it('workspace deactivation (kill per session) evicts every terminal under the workspace', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({ spawner, userEnv: async () => testUserEnv(), scope });
    const workspace = testWorkspace();
    const keys = [
      { workspace, id: 'terminal-1' },
      { workspace, id: 'terminal-2' },
    ];
    for (const key of keys) {
      await runtime.start({ key, spec: { cwd: '/repo', env: {} } });
    }
    spawner.processes[1]!.emitExit({ exitCode: 0, signal: null });

    for (const entry of Object.values(await sessions(runtime))) {
      await runtime.kill(entry.key);
    }

    expect(await sessions(runtime)).toEqual({});
    for (const key of keys) {
      expectNoSessionResidue(`${workspaceKey(workspace)}:${key.id}`, leakContainers(runtime));
    }
    await scope.dispose();
  });

  it('kills detached interactive terminals after the configured grace period', async () => {
    const clock = createManualClock(0);
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      scope,
      clock,
      lifecycle: {
        terminal: { kind: 'while-attached', graceMs: 1_000 },
        sweepIntervalMs: 100,
      },
    });
    const workspace = testWorkspace();
    const key = { workspace, id: 'terminal-1' };
    const sessionKey = `${workspaceKey(workspace)}:terminal-1`;
    await runtime.start({ key, spec: { cwd: '/repo', env: {} } });
    const unsubscribe = await runtime.outputLog(key).subscribe(() => {});
    unsubscribe();

    await clock.advanceBy(1_200);

    expect(spawner.processes[0]!.isExited).toBe(true);
    // Sweeper deactivation is a full evict, not just a kill.
    expect(await sessions(runtime)).toEqual({});
    expectNoSessionResidue(sessionKey, leakContainers(runtime));
    await scope.dispose();
  });

  it('killTmuxSessions falls back to each legacy name when metadata is absent', async () => {
    const exec = fakeExec();
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      createExecutionContext: () => exec,
      scope,
    });

    const result = await runtime.killTmuxSessions({
      sessionIdentities: ['session1', 'session2'],
    });

    expect(result).toEqual({ success: true, data: undefined });
    expect(exec.exec).toHaveBeenCalledTimes(3);
    expect(exec.exec).toHaveBeenCalledWith(
      'tmux',
      ['kill-session', '-t', `=${makeLegacyTmuxSessionName('session1')}`],
      { timeout: TMUX_COMMAND_TIMEOUT_MS }
    );
    expect(exec.exec).toHaveBeenCalledWith(
      'tmux',
      ['kill-session', '-t', `=${makeLegacyTmuxSessionName('session2')}`],
      { timeout: TMUX_COMMAND_TIMEOUT_MS }
    );
    await scope.dispose();
  });

  it('killTmuxSessions discovers a renamed session by identity metadata', async () => {
    const identity = 'project:task:terminal';
    const encodedIdentity = Buffer.from(JSON.stringify({ version: 1, identity }), 'utf8').toString(
      'base64url'
    );
    const exec = fakeExec();
    exec.exec.mockResolvedValueOnce({
      stdout: `manually-renamed\t42\tv1:${encodedIdentity}\n`,
      stderr: '',
    });
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      createExecutionContext: () => exec,
      scope,
    });

    const result = await runtime.killTmuxSessions({
      sessionIdentities: [identity],
      workspaceLabel: 'workspace',
    });

    expect(result).toEqual({ success: true, data: undefined });
    expect(exec.exec).toHaveBeenCalledWith('tmux', ['kill-session', '-t', '=manually-renamed'], {
      timeout: TMUX_COMMAND_TIMEOUT_MS,
    });
    expect(exec.exec).toHaveBeenCalledWith(
      'tmux',
      ['kill-session', '-t', `=${makeTmuxSessionName(identity, 'workspace')}`],
      { timeout: TMUX_COMMAND_TIMEOUT_MS }
    );
    expect(exec.exec).toHaveBeenCalledWith(
      'tmux',
      ['kill-session', '-t', `=${makeLegacyTmuxSessionName(identity)}`],
      { timeout: TMUX_COMMAND_TIMEOUT_MS }
    );
    await scope.dispose();
  });

  it('killTmuxSessions uses deterministic names when identity discovery fails', async () => {
    const exec = fakeExec();
    exec.exec.mockRejectedValueOnce(new Error('inventory failed'));
    const logger = { ...noopLogger, warn: vi.fn() };
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      createExecutionContext: () => exec,
      logger,
      scope,
    });
    const identity = 'project:task:terminal';

    const result = await runtime.killTmuxSessions({
      sessionIdentities: [identity],
      workspaceLabel: 'workspace',
    });

    expect(result).toEqual({ success: true, data: undefined });
    expect(exec.exec).toHaveBeenCalledWith(
      'tmux',
      ['kill-session', '-t', `=${makeTmuxSessionName(identity, 'workspace')}`],
      { timeout: TMUX_COMMAND_TIMEOUT_MS }
    );
    expect(exec.exec).toHaveBeenCalledWith(
      'tmux',
      ['kill-session', '-t', `=${makeLegacyTmuxSessionName(identity)}`],
      { timeout: TMUX_COMMAND_TIMEOUT_MS }
    );
    expect(logger.warn).toHaveBeenCalledOnce();
    await scope.dispose();
  });

  it('killTmuxSessions succeeds even when sessions are missing', async () => {
    const exec = fakeExec();
    exec.exec.mockResolvedValueOnce({ stdout: '', stderr: '' });
    exec.exec.mockRejectedValueOnce(new Error('no session'));
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      createExecutionContext: () => exec,
      scope,
    });

    const result = await runtime.killTmuxSessions({
      sessionIdentities: ['missing'],
    });

    expect(result).toEqual({ success: true, data: undefined });
    await scope.dispose();
  });

  it('killTmuxSessions returns ok without calling exec when no exec is injected', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({ spawner, userEnv: async () => testUserEnv(), scope });

    const result = await runtime.killTmuxSessions({
      sessionIdentities: ['session1'],
    });

    expect(result).toEqual({ success: true, data: undefined });
    await scope.dispose();
  });

  it.each([false, true])('answers terminal probes on the host only with tmux=%s', async (tmux) => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals-probe-replies' });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      createExecutionContext: () => fakeExec(),
      scope,
    });
    const key = { workspace: testWorkspace(), id: 'terminal-1' };
    const replies = '\x1b[?1;2c\x1b[>0;276;0c\x1bP>|XTerm(380)\x1b\\';
    try {
      await runtime.start({ key, spec: { cwd: '/repo', env: {}, tmux } });
      spawner.processes[0]!.emitData('\x1b[c\x1b[>c');
      runtime.sendInput(key, replies.repeat(4));
      runtime.sendInput(key, 'echo hello\r');
      runtime.sendInput(key, '\x1b[6;10R');
      expect(spawner.processes[0]!.writes).toEqual([
        ...(tmux && process.platform !== 'win32' ? ['\x1b[?1;2c', '\x1b[>0;276;0c'] : []),
        replies.repeat(4),
        'echo hello\r',
        '\x1b[6;10R',
      ]);
    } finally {
      await scope.dispose();
    }
  });

  it('starts tmux terminals with a readable name and stable identity metadata', async () => {
    const exec = fakeExec();
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals-readable-tmux' });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      createExecutionContext: () => exec,
      scope,
    });

    await runtime.start({
      key: { workspace: testWorkspace(), id: 'terminal-1' },
      spec: { cwd: '/repo/Fix login', env: {}, tmux: true },
    });

    const { invocation } = spawner.specs[0]!;
    expect(invocation.kind).toBe('argv');
    if (invocation.kind !== 'argv') throw new Error('Expected argv invocation');
    expect(invocation.argv[1]).toMatch(/fix-login-[a-f0-9]{10}/u);
    expect(invocation.argv[1]).toContain('@emdash_identity');
    expect(exec.exec).toHaveBeenCalledWith(
      'tmux',
      ['-u', 'list-sessions', '-F', '#{session_name}\t#{session_activity}\t#{@emdash_identity}'],
      { timeout: TMUX_COMMAND_TIMEOUT_MS }
    );
    await scope.dispose();
  });

  it('resolves shell intent on the runtime host and spawns the resolved shell', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const shellResolver = new FakeShellResolver({
      profile: posixShellProfile({ executable: '/opt/homebrew/bin/zsh' }),
    });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      scope,
      createShellResolver: () => shellResolver,
    });
    const workspace = testWorkspace();

    await runtime.start({
      key: { workspace, id: 'terminal-1' },
      spec: { cwd: '/repo', env: {}, shellIntent: 'zsh' },
    });

    expect(shellResolver.resolveCalls).toEqual(['zsh']);
    expect(spawner.specs[0]!.invocation).toEqual({
      kind: 'argv',
      executable: '/opt/homebrew/bin/zsh',
      argv: ['-il'],
    });
    await scope.dispose();
  });

  it('does not consult the shell resolver when no intent is provided', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const shellResolver = new FakeShellResolver();
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      scope,
      createShellResolver: () => shellResolver,
    });
    const workspace = testWorkspace();

    await runtime.start({
      key: { workspace, id: 'terminal-1' },
      spec: { cwd: '/repo', env: {} },
    });

    expect(shellResolver.resolveCalls).toEqual([]);
    await scope.dispose();
  });

  it('logs a fallback when the requested shell is unavailable on the host', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const warn = vi.fn();
    const shellResolver = new FakeShellResolver({
      profile: posixShellProfile({ id: 'target-default', resolvedFromSystem: true }),
      fallback: { shell: 'fish', message: 'fish is not available on this host' },
    });
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      scope,
      createShellResolver: () => shellResolver,
      logger: { ...noopLogger, warn },
    });
    const workspace = testWorkspace();

    await runtime.start({
      key: { workspace, id: 'terminal-1' },
      spec: { cwd: '/repo', env: {}, shellIntent: 'fish' },
    });

    expect(warn).toHaveBeenCalledWith(
      'terminals: falling back to system shell',
      expect.objectContaining({ terminalId: 'terminal-1', shell: 'fish' })
    );
    await scope.dispose();
  });

  it('returns host shell availability from the injected resolver', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const availability: TerminalShellAvailability[] = [
      { id: 'system', label: 'zsh', isSystemDefault: true, available: true },
      { id: 'bash', label: 'bash', isSystemDefault: false, available: true },
    ];
    const runtime = new TerminalsRuntime({
      spawner,
      userEnv: async () => testUserEnv(),
      scope,
      createShellResolver: () => new FakeShellResolver({ availability }),
    });

    await expect(runtime.getShellAvailability()).resolves.toEqual({
      success: true,
      data: availability,
    });
    await scope.dispose();
  });

  it('fails shell availability when no resolver is configured', async () => {
    const spawner = new FakePtySpawner();
    const scope = createScope({ label: 'test-terminals' });
    const runtime = new TerminalsRuntime({ spawner, userEnv: async () => testUserEnv(), scope });

    await expect(runtime.getShellAvailability()).resolves.toMatchObject({
      success: false,
      error: { type: 'shell-availability-failed' },
    });
    await scope.dispose();
  });
});

function testWorkspace(): HostFileRef {
  return hostFileRef(LOCAL_HOST_REF, parseAbsoluteWorkspace('/repo'));
}

function parseAbsoluteWorkspace(path: string) {
  const parsed = parseAbsolute(path, { profile: { style: 'posix' } });
  if (!parsed.success) throw new Error(parsed.error.message);
  return parsed.data;
}

function testUserEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
}

function fakeExec(): IExecutionContext & { exec: ReturnType<typeof vi.fn> } {
  return {
    exec: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
    execStreaming: vi.fn().mockResolvedValue({ exitCode: 0 }),
    dispose: vi.fn(),
  };
}

/** A tmux server reduced to the sessions it holds; `exec` answers list and kill commands. */
function fakeTmuxServer() {
  const sessions = new Set<string>();
  const killed: string[] = [];
  let lists = 0;
  const exec = fakeExec();
  exec.exec.mockImplementation(async (_command: string, args: string[]) => {
    if (args.includes('list-sessions')) {
      lists += 1;
      return { stdout: [...sessions].map((name) => `${name}\t42\t\n`).join(''), stderr: '' };
    }
    if (args[0] === 'kill-session') {
      const name = String(args[2]).slice(1);
      if (!sessions.delete(name)) throw new Error(`can't find session: ${name}`);
      killed.push(name);
    }
    return { stdout: '', stderr: '' };
  });
  return { exec, sessions, killed, listCount: () => lists };
}

type RuntimeInternals = {
  gitCredentialChannels: { held: Map<string, unknown> };
  logs: Map<string, unknown>;
  sessionKeys: Map<string, unknown>;
  interactiveConfigs: Map<string, unknown>;
  startCounts: Map<string, unknown>;
  pendingStarts: Map<string, unknown>;
  tmuxLaunches: Map<string, unknown>;
  previewTracker: { has(key: string): boolean };
  registry: { get(key: string): unknown };
};

/** Reflects over the runtime's per-key maps so the shared leak check can see them. */
function leakContainers(runtime: TerminalsRuntime): LeakCheckContainer[] {
  const internals = runtime as unknown as RuntimeInternals;
  return [
    mapContainer('gitCredentialChannels', internals.gitCredentialChannels.held),
    mapContainer('logs', internals.logs),
    mapContainer('sessionKeys', internals.sessionKeys),
    mapContainer('interactiveConfigs', internals.interactiveConfigs),
    mapContainer('startCounts', internals.startCounts),
    mapContainer('pendingStarts', internals.pendingStarts),
    mapContainer('tmuxLaunches', internals.tmuxLaunches),
    { name: 'previewTracker', has: (key) => internals.previewTracker.has(key) },
    { name: 'ptyRegistry', has: (key) => internals.registry.get(key) !== undefined },
  ];
}

async function sessions(runtime: TerminalsRuntime): Promise<Record<string, TerminalSessionState>> {
  const lease = runtime.sessionsHost.acquireState(undefined, 'list');
  try {
    const source = await lease.ready();
    return (await source.snapshot()).data as Record<string, TerminalSessionState>;
  } finally {
    await lease.release();
  }
}

async function devServers(runtime: TerminalsRuntime) {
  const lease = runtime.devServersHost.acquireState(undefined, 'list');
  try {
    const source = await lease.ready();
    return (await source.snapshot()).data as Record<string, unknown>;
  } finally {
    await lease.release();
  }
}

function workspaceKey(workspace: HostFileRef): string {
  return resourceKeyFromFileRef(workspace);
}
