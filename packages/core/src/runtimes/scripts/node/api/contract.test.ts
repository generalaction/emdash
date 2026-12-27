import { promises as fs } from 'node:fs';
import path from 'node:path';
import { noopLogger } from '@emdash/shared/logger';
import { deferred } from '@emdash/shared/testing';
import { remote, snapshot } from '@emdash/wire/state';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scriptsContract, startScriptRunInputSchema } from '#runtimes/scripts/api';
import { ScriptsRuntime } from '#runtimes/scripts/node/runtime';
import { FakePtySpawner } from '#services/pty/testing';
import { createScriptsController } from './controller';

const WORKSPACE = path.resolve('/work/trees/task-1');
const FACTS = { workspaceId: 'ws-1', repositoryPath: '/repos/app', branch: 'feature-x' };
describe('scripts runtime contract', () => {
  let spawner: FakePtySpawner;
  let runtime: ScriptsRuntime;
  let wire: TestWire<typeof scriptsContract>;

  beforeEach(() => {
    spawner = new FakePtySpawner();
    runtime = new ScriptsRuntime({
      spawner,
      userEnv: async () => ({
        HOME: '/home/test',
        PATH: '/usr/bin',
        SHELL: '/bin/sh',
        USER_VALUE: 'kept',
      }),
      portProbe: async () => true,
    });
    wire = createTestWire(scriptsContract, createScriptsController(runtime));
  });

  afterEach(() => {
    wire.dispose();
    runtime.dispose();
  });

  async function runsFor(workspacePath: string) {
    const runs = remote(scriptsContract.runs, wire.client.runs);
    const model = runs({ workspacePath });
    try {
      await model.states.current.refresh();
      return snapshot(model.states.current).value ?? {};
    } finally {
      await runs.dispose();
    }
  }

  function start(script: 'prepare' | 'setup' | 'run', overrides: Record<string, unknown> = {}) {
    const commands = {
      prepare: 'echo prepare',
      setup: 'pnpm install',
      run: 'pnpm dev',
    };
    return wire.client.start({
      workspacePath: WORKSPACE,
      script,
      provenance: 'activation',
      facts: FACTS,
      command: commands[script],
      shellSetup: '',
      ...overrides,
    });
  }

  it('requires callers to supply command and resolved shellSetup', () => {
    const input = {
      workspacePath: WORKSPACE,
      script: 'setup',
      provenance: 'manual',
      facts: FACTS,
      command: 'pnpm install',
      shellSetup: '',
    };
    expect(startScriptRunInputSchema.safeParse(input).success).toBe(true);
    const { command: _command, ...withoutCommand } = input;
    expect(startScriptRunInputSchema.safeParse(withoutCommand).success).toBe(false);
    const { shellSetup: _shellSetup, ...withoutShellSetup } = input;
    expect(startScriptRunInputSchema.safeParse(withoutShellSetup).success).toBe(false);
  });

  it('runs a script to success: spawn spec, run state, exit code, and tail retention', async () => {
    const started = await start('setup', {
      provenance: 'manual',
      env: {
        CLAUDE_CONFIG_DIR: '/tmp/claude-project',
        EMDASH_TASK_ID: 'cannot-override',
      },
    });
    expect(started.success && started.data.status).toBe('running');

    const spec = spawner.specs[0]!;
    expect(spec.invocation.kind === 'argv' ? spec.invocation.argv.at(-1) : null).toBe(
      'pnpm install'
    );
    expect(spec.cwd).toBe(WORKSPACE);
    expect(spec.env).toMatchObject({
      EMDASH_TASK_ID: 'ws-1',
      EMDASH_TASK_NAME: 'feature-x',
      EMDASH_ROOT_PATH: '/repos/app',
      CLAUDE_CONFIG_DIR: '/tmp/claude-project',
    });
    expect(spec.env?.USER_VALUE).toBe('kept');
    expect(spec.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(spec.env?.NODE_ENV).toBeUndefined();

    spawner.processes[0]!.emitData('installing...\n');
    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });

    const settled = await wire.client.wait({ workspacePath: WORKSPACE, script: 'setup' });
    expect(settled.success && settled.data).toMatchObject({
      status: 'succeeded',
      provenance: 'manual',
      exitCode: 0,
      outputTail: 'installing...\n',
    });

    // The tail and the run record survive the exit in the live model.
    const runs = await runsFor(WORKSPACE);
    expect(runs.setup).toMatchObject({ status: 'succeeded', outputTail: 'installing...\n' });
  });

  it('loads the current user env for each newly started script', async () => {
    let userEnv = { PATH: '/tools/old', USER_VALUE: 'before-refresh' };
    const refreshedSpawner = new FakePtySpawner();
    const refreshedRuntime = new ScriptsRuntime({
      spawner: refreshedSpawner,
      userEnv: async () => userEnv,
    });

    try {
      await refreshedRuntime.start({
        workspacePath: WORKSPACE,
        script: 'setup',
        provenance: 'manual',
        facts: FACTS,
        command: 'tool-before-refresh',
        shellSetup: '',
      });

      userEnv = { PATH: '/tools/new', USER_VALUE: 'after-refresh' };
      await refreshedRuntime.start({
        workspacePath: WORKSPACE,
        script: 'prepare',
        provenance: 'manual',
        facts: FACTS,
        command: 'tool-after-refresh',
        shellSetup: '',
      });

      expect(refreshedSpawner.specs[0]!.env).toMatchObject({
        PATH: '/tools/old',
        USER_VALUE: 'before-refresh',
      });
      expect(refreshedSpawner.specs[1]!.env).toMatchObject({
        PATH: '/tools/new',
        USER_VALUE: 'after-refresh',
      });
    } finally {
      refreshedRuntime.dispose();
    }
  });

  it('rejects a second start of a running script; different scripts run concurrently', async () => {
    await start('run');
    const again = await start('run');
    expect(!again.success && again.error.type).toBe('run-in-flight');

    const other = await start('setup');
    expect(other.success).toBe(true);
    expect(spawner.processes).toHaveLength(2);
  });

  it('stop settles the run as cancelled regardless of who started it', async () => {
    await start('run');
    const stopped = await wire.client.stop({ workspacePath: WORKSPACE, script: 'run' });
    expect(stopped.success).toBe(true);

    const settled = await wire.client.wait({ workspacePath: WORKSPACE, script: 'run' });
    expect(settled.success && settled.data.status).toBe('cancelled');
  });

  it('a timed-out run settles as timed-out, distinct from failed and cancelled', async () => {
    await start('prepare', { timeoutMs: 20 });
    const settled = await wire.client.wait({ workspacePath: WORKSPACE, script: 'prepare' });
    expect(settled.success && settled.data.status).toBe('timed-out');
    expect(settled.success && settled.data.message).toContain('Timed out');
  });

  it('a non-zero exit settles as failed with the exit code and message', async () => {
    await start('setup');
    spawner.processes[0]!.emitData('boom\n');
    spawner.processes[0]!.emitExit({ exitCode: 3, signal: null });

    const settled = await wire.client.wait({ workspacePath: WORKSPACE, script: 'setup' });
    expect(settled.success && settled.data).toMatchObject({
      status: 'failed',
      exitCode: 3,
      outputTail: 'boom\n',
    });
    expect(settled.success && settled.data.message).toContain('code 3');
  });

  it.each([
    ['exit', 'failed', 3, 'Exited with code 3'],
    ['stop', 'cancelled', null, 'Stopped'],
    ['timeout', 'timed-out', null, 'Timed out after 17000ms'],
  ] as const)(
    'settles an unobserved run on %s after the state linger',
    async (end, status, exitCode, message) => {
      vi.useFakeTimers();
      try {
        const started = await start('setup', { timeoutMs: 17_000 });
        if (!started.success) throw new Error(started.error.message);
        const key = {
          workspacePath: WORKSPACE,
          script: 'setup' as const,
          runId: started.data.runId,
        };
        const waited = runtime.wait(key);
        await vi.advanceTimersByTimeAsync(16_000);
        spawner.processes[0]!.emitData('late output\n');
        if (end === 'exit') spawner.processes[0]!.emitExit({ exitCode, signal: null });
        if (end === 'stop') runtime.stop(key);
        await vi.advanceTimersByTimeAsync(1_000);

        await expect(Promise.race([waited, 'pending'])).resolves.toMatchObject({
          success: true,
          data: { ...started.data, status, exitCode, message, outputTail: 'late output\n' },
        });
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('leaves the newest of overlapping starts running and reports the older one as replaced', async () => {
    const releaseFirst = deferred<void>();
    const fake = new FakePtySpawner();
    let calls = 0;
    const overlapping = new ScriptsRuntime({
      spawner: {
        spawn: async (spec) => {
          calls += 1;
          if (calls === 1) await releaseFirst.promise;
          return fake.spawn(spec);
        },
      },
      userEnv: async () => ({ HOME: '/home/test', PATH: '/usr/bin', SHELL: '/bin/sh' }),
      portProbe: async () => true,
    });
    const input = {
      workspacePath: WORKSPACE,
      script: 'run' as const,
      provenance: 'manual' as const,
      facts: FACTS,
      command: 'pnpm dev',
      shellSetup: '',
    };
    try {
      const first = overlapping.start(input);
      await vi.waitFor(() => expect(calls).toBe(1));
      const second = await overlapping.start(input);
      releaseFirst.resolve();
      const replaced = await first;

      expect(second).toMatchObject({ success: true, data: { status: 'running' } });
      expect(replaced).toMatchObject({
        success: true,
        data: { status: 'cancelled', message: 'Replaced by a newer run' },
      });
      // The older start's process (spawned last) was killed; the newer run is left running.
      expect(fake.processes).toHaveLength(2);
      const [newer, older] = fake.processes;
      expect(older!.getPid()).not.toBe(newer!.getPid());
      expect(newer!.killCount).toBe(0);
      expect(older!.killCount).toBe(1);
      const waited = overlapping.wait({ workspacePath: WORKSPACE, script: 'run' });
      newer!.emitExit({ exitCode: 0, signal: null });
      await expect(waited).resolves.toMatchObject({
        success: true,
        data: { runId: second.success ? second.data.runId : '', status: 'succeeded' },
      });
    } finally {
      overlapping.dispose();
    }
  });

  it('settles an unobserved run replaced after the state linger and cleans up its timer and URL', async () => {
    vi.useFakeTimers();
    const env = { HOME: '/home/test', PATH: '/usr/bin', SHELL: '/bin/sh' };
    const newerEnv = deferred<Record<string, string>>();
    const fake = new FakePtySpawner();
    const info = vi.fn();
    let calls = 0;
    const overlapping = new ScriptsRuntime({
      spawner: fake,
      // The older start's env resolves first, so it spawns and becomes active while the newer
      // start, which already passed the in-flight guard, still waits for its env.
      userEnv: async () => {
        calls += 1;
        return calls === 1 ? env : newerEnv.promise;
      },
      portProbe: async () => true,
      logger: { ...noopLogger, info },
    });
    const previewWire = createTestWire(scriptsContract, createScriptsController(overlapping));
    const ports = async () => {
      const list = await previewWire.client.devServers.state(undefined, 'list').snapshot();
      return Object.values(list.data).map((server) => server.port);
    };
    const input = {
      workspacePath: WORKSPACE,
      script: 'setup' as const,
      provenance: 'activation' as const,
      facts: FACTS,
      command: 'pnpm install',
      shellSetup: '',
    };
    try {
      const first = overlapping.start({ ...input, timeoutMs: 17_000 });
      const second = overlapping.start({ ...input, provenance: 'manual' });
      const older = await first;
      expect(older).toMatchObject({ success: true, data: { status: 'running' } });
      const olderRunId = older.success ? older.data.runId : '';
      const waited = overlapping.wait({
        workspacePath: WORKSPACE,
        script: 'setup',
        runId: olderRunId,
      });

      await vi.advanceTimersByTimeAsync(16_000);
      fake.processes[0]!.emitData('http://localhost:5173\n');
      expect(await ports()).toEqual([5173]);
      newerEnv.resolve(env);
      const newer = await second;

      expect(newer).toMatchObject({ success: true, data: { status: 'running' } });
      expect(fake.processes.map((process) => process.killCount)).toEqual([1, 0]);
      await expect(Promise.race([waited, 'pending'])).resolves.toMatchObject({
        success: true,
        data: {
          runId: olderRunId,
          status: 'cancelled',
          message: 'Replaced by a newer run',
          outputTail: 'http://localhost:5173\n',
        },
      });
      fake.processes[1]!.emitData('http://localhost:5174\n');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(info).not.toHaveBeenCalledWith(
        expect.stringContaining('timed out'),
        expect.anything()
      );
      expect(await ports()).toEqual([5174]);
      const waitedNewer = overlapping.wait({ workspacePath: WORKSPACE, script: 'setup' });
      fake.processes[1]!.emitExit({ exitCode: 0, signal: null });
      await expect(waitedNewer).resolves.toMatchObject({
        success: true,
        data: { runId: newer.success ? newer.data.runId : '', status: 'succeeded' },
      });
    } finally {
      previewWire.dispose();
      overlapping.dispose();
      vi.useRealTimers();
    }
  });

  it('reports a start cancelled by shutdown as such, not as replaced', async () => {
    const release = deferred<void>();
    const spawning = deferred<void>();
    const fake = new FakePtySpawner();
    const stopping = new ScriptsRuntime({
      spawner: {
        spawn: async (spec) => {
          spawning.resolve();
          await release.promise;
          return fake.spawn(spec);
        },
      },
      userEnv: async () => ({ HOME: '/home/test', PATH: '/usr/bin', SHELL: '/bin/sh' }),
      portProbe: async () => true,
    });
    const started = stopping.start({
      workspacePath: WORKSPACE,
      script: 'run',
      provenance: 'manual',
      facts: FACTS,
      command: 'pnpm dev',
      shellSetup: '',
    });
    await spawning.promise;
    stopping.dispose();
    release.resolve();

    await expect(started).resolves.toMatchObject({
      success: true,
      data: { status: 'cancelled', message: 'Scripts runtime shut down' },
    });
    expect(fake.processes[0]?.killCount).toBe(1);
  });

  it('does not launch a script if shutdown happens during environment resolution', async () => {
    const env = deferred<Record<string, string>>();
    const fake = new FakePtySpawner();
    const stopping = new ScriptsRuntime({ spawner: fake, userEnv: () => env.promise });
    const started = stopping.start({
      workspacePath: WORKSPACE,
      script: 'run',
      provenance: 'manual',
      facts: FACTS,
      command: 'pnpm dev',
      shellSetup: '',
    });
    stopping.dispose();
    env.resolve({ HOME: '/home/test', PATH: '/usr/bin', SHELL: '/bin/sh' });

    await expect(started).resolves.toMatchObject({
      success: true,
      data: { status: 'cancelled', message: 'Scripts runtime shut down' },
    });
    expect(fake.processes).toHaveLength(0);
  });

  it('still reports a replaced start as replaced when shutdown follows the replacement', async () => {
    const releaseFirst = deferred<void>();
    const fake = new FakePtySpawner();
    let calls = 0;
    const overlapping = new ScriptsRuntime({
      spawner: {
        spawn: async (spec) => {
          calls += 1;
          if (calls === 1) await releaseFirst.promise;
          return fake.spawn(spec);
        },
      },
      userEnv: async () => ({ HOME: '/home/test', PATH: '/usr/bin', SHELL: '/bin/sh' }),
      portProbe: async () => true,
    });
    const input = {
      workspacePath: WORKSPACE,
      script: 'run' as const,
      provenance: 'manual' as const,
      facts: FACTS,
      command: 'pnpm dev',
      shellSetup: '',
    };
    const first = overlapping.start(input);
    try {
      await vi.waitFor(() => expect(calls).toBe(1));
      const second = await overlapping.start(input);
      expect(second).toMatchObject({ success: true, data: { status: 'running' } });
      overlapping.dispose();
      releaseFirst.resolve();

      await expect(first).resolves.toMatchObject({
        success: true,
        data: { status: 'cancelled', message: 'Replaced by a newer run' },
      });
    } finally {
      overlapping.dispose();
      releaseFirst.resolve();
      await first;
    }
  });

  it('a re-run replaces the previous run record', async () => {
    await start('setup');
    spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
    await wire.client.wait({ workspacePath: WORKSPACE, script: 'setup' });

    const second = await start('setup', { provenance: 'retry' });
    expect(second.success).toBe(true);
    spawner.processes[1]!.emitExit({ exitCode: 0, signal: null });
    const settled = await wire.client.wait({ workspacePath: WORKSPACE, script: 'setup' });
    expect(settled.success && settled.data).toMatchObject({
      status: 'succeeded',
      provenance: 'retry',
    });

    const runs = await runsFor(WORKSPACE);
    expect(runs.setup?.status).toBe('succeeded');
  });

  it('executes the supplied command', async () => {
    const result = await start('setup', { command: 'echo personal setup' });
    expect(result.success).toBe(true);
    const { invocation } = spawner.specs[0]!;
    expect(invocation.kind === 'argv' ? invocation.argv.at(-1) : null).toBe('echo personal setup');
  });

  it('stop and wait on a workspace with no runs return not-found', async () => {
    const stopped = await wire.client.stop({
      workspacePath: path.resolve('/nowhere'),
      script: 'run',
    });
    expect(!stopped.success && stopped.error.type).toBe('not-found');
    const waited = await wire.client.wait({
      workspacePath: path.resolve('/nowhere'),
      script: 'run',
    });
    expect(!waited.success && waited.error.type).toBe('not-found');
  });

  it('detects dev-server URLs in run output and prunes them when the run exits', async () => {
    const devServers = remote(scriptsContract.devServers, wire.client.devServers);
    const model = devServers(undefined);
    try {
      await start('run');
      spawner.processes[0]!.emitData('Local: http://[::1]:5173/app\n');

      await expect
        .poll(async () => {
          await model.states.list.refresh();
          return Object.values(snapshot(model.states.list).value ?? {});
        })
        .toMatchObject([
          {
            key: { workspacePath: WORKSPACE, script: 'run' },
            protocol: 'http:',
            host: '::1',
            port: 5173,
            urlPath: '/app',
          },
        ]);

      spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
      await expect
        .poll(async () => {
          await model.states.list.refresh();
          return snapshot(model.states.list).value ?? {};
        })
        .toEqual({});
    } finally {
      await devServers.dispose();
    }
  });

  it('uses exactly the supplied command and shellSetup without reading config files', async () => {
    const readFile = vi.spyOn(fs, 'readFile');
    try {
      await start('setup', {
        command: 'echo supplied command',
        shellSetup: 'source /supplied/profile',
      });
      const { invocation } = spawner.specs[0]!;
      expect(invocation.kind === 'argv' ? invocation.argv.at(-1) : null).toBe(
        'source /supplied/profile\ncase $? in 0) ;; *) exit $? ;; esac\necho supplied command'
      );
      expect(readFile).not.toHaveBeenCalled();
    } finally {
      readFile.mockRestore();
    }
  });

  it('resolves the Windows host default and runs shellSetup in the same shell', async () => {
    const windowsSpawner = new FakePtySpawner();
    const windowsRuntime = new ScriptsRuntime({
      spawner: windowsSpawner,
      platform: 'win32',
      userEnv: async () => ({
        Path: 'C:\\Tools',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      }),
    });
    try {
      const result = await windowsRuntime.start({
        workspacePath: 'C:\\workspace',
        script: 'setup',
        provenance: 'manual',
        facts: { workspaceId: 'ws-windows' },
        command: 'pnpm install',
        shellSetup: 'set READY=1',
      });

      expect(result.success).toBe(true);
      expect(windowsSpawner.specs[0]).toMatchObject({
        invocation: {
          kind: 'windows-command-line',
          executable: 'C:\\Windows\\System32\\cmd.exe',
          rawArguments: '/d /s /c set READY=1|| exit& pnpm install',
        },
      });
    } finally {
      windowsRuntime.dispose();
    }
  });

  it('treats Windows casing variants as one script-run guard and live state', async () => {
    const windowsSpawner = new FakePtySpawner();
    const windowsRuntime = new ScriptsRuntime({
      spawner: windowsSpawner,
      platform: 'win32',
      userEnv: async () => ({ ComSpec: 'C:\\Windows\\System32\\cmd.exe' }),
    });
    const windowsWire = createTestWire(scriptsContract, createScriptsController(windowsRuntime));
    try {
      const first = await windowsWire.client.start({
        workspacePath: 'C:\\Repo',
        script: 'run',
        provenance: 'manual',
        facts: { workspaceId: 'windows' },
        command: 'pnpm dev',
        shellSetup: '',
      });
      const duplicate = await windowsWire.client.start({
        workspacePath: 'c:\\repo',
        script: 'run',
        provenance: 'manual',
        facts: { workspaceId: 'windows' },
        command: 'pnpm dev',
        shellSetup: '',
      });

      expect(first.success).toBe(true);
      expect(duplicate).toMatchObject({ success: false, error: { type: 'run-in-flight' } });
      expect(windowsSpawner.processes).toHaveLength(1);
      expect(await windowsWire.client.stop({ workspacePath: 'c:\\REPO', script: 'run' })).toEqual({
        success: true,
        data: undefined,
      });
      expect(
        await windowsWire.client.wait({ workspacePath: 'C:\\repo', script: 'run' })
      ).toMatchObject({ success: true, data: { status: 'cancelled' } });
    } finally {
      windowsWire.dispose();
      windowsRuntime.dispose();
    }
  });
});
