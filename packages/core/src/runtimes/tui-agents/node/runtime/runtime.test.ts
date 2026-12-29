import { err, ok } from '@emdash/shared';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import { createManualClock, deferred, type ManualClock } from '@emdash/shared/testing';
import { ReplicaLog } from '@emdash/wire/live';
import { defineContract } from '@emdash/wire/rpc';
import { peek } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { describe, expect, it, vi } from 'vitest';
import { buildAllowlistedAgentEnv, currentAgentEnvPlatform } from '#primitives/agent-env/api';
import type { TuiAgentStartInput } from '#runtimes/tui-agents/api';
import { tuiAgentsContract } from '#runtimes/tui-agents/api';
import type {
  AgentPluginHost,
  ITrustBehavior,
  ResolvedTuiProvider,
} from '#services/agent-plugins/api/plugins';
import type { ConversationLifecycleReporter } from '#services/conversation-reports/node';
import { createRecordingConversationLifecycleReporter } from '#services/conversation-reports/node/testing';
import type { IExecutionContext } from '#services/exec/api';
import {
  makeLegacyTmuxSessionName,
  makeTmuxSessionName,
  type PtySpawner,
  TMUX_COMMAND_TIMEOUT_MS,
} from '#services/pty/api';
import { FakePtyProcess, FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import {
  expectNoSessionResidue,
  mapContainer,
  type LeakCheckContainer,
} from '#services/session-lifecycle/node/testing';
import type { PromptSpillResult } from './prompt-spill';
import { TMUX_LAUNCH_TIMEOUT_MS, TuiAgentsRuntime } from './runtime';

function createRuntime(
  options: {
    clock?: ManualClock;
    lifecycle?: ConstructorParameters<typeof TuiAgentsRuntime>[0]['lifecycle'];
    exec?: Partial<IExecutionContext>;
    intents?: ReturnType<typeof createMemorySessionIntentStore>;
    conversationReports?: ConversationLifecycleReporter;
    hooks?: ResolvedTuiProvider['hooks'];
    trustWorkspace?: ITrustBehavior['trustWorkspace'];
    spillPrompt?: (prompt: string) => Promise<PromptSpillResult>;
    platform?: NodeJS.Platform;
    userEnv?: NodeJS.ProcessEnv;
    commandEnv?: Record<string, string>;
    command?: string;
    args?: string[];
    releaseGitCredentialChannel?: (nonce: string) => Promise<void>;
    logger?: Logger;
  } = {}
) {
  const spawner = new FakePtySpawner();
  const hooks = options.hooks ?? { kind: 'none' as const };
  const provider: ResolvedTuiProvider = {
    name: 'Test Agent',
    prompt: { kind: 'argv' },
    hooks,
    buildCommand: () => ({ command: 'agent', args: ['run'], env: {} }),
  };
  const agentHost = {
    homeDir: '/home/test-user',
    resolveTuiProvider: vi.fn(() => provider),
    get: vi.fn(() => ({
      capabilities: { hooks },
      behavior: options.trustWorkspace ? { trust: { trustWorkspace: options.trustWorkspace } } : {},
    })),
    buildPromptCommand: vi.fn(() =>
      Promise.resolve(
        ok({
          command: options.command ?? 'agent',
          args: options.args ?? ['run', 'hello world'],
          env: options.commandEnv ?? { AGENT: '1' },
        })
      )
    ),
  } as unknown as AgentPluginHost;
  const exec = {
    exec: vi.fn(() => Promise.resolve({ stdout: '', stderr: '' })),
    execStreaming: vi.fn(() => Promise.resolve({ exitCode: 0 })),
    dispose: vi.fn(),
    ...options.exec,
  } satisfies IExecutionContext;
  const runtime = new TuiAgentsRuntime({
    agentHost,
    env: async () =>
      options.userEnv ??
      (options.platform === 'win32'
        ? { Path: 'C:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' }
        : { PATH: '/bin', SHELL: '/bin/bash' }),
    exec,
    intents: options.intents ?? createMemorySessionIntentStore(),
    conversationReports: options.conversationReports,
    spawner,
    clock: options.clock,
    platform: options.platform,
    lifecycle: options.lifecycle,
    spillPrompt: options.spillPrompt,
    releaseGitCredentialChannel: options.releaseGitCredentialChannel,
    logger: options.logger ?? noopLogger,
  });
  return { runtime, spawner, agentHost, exec };
}

function gatedTmuxListSessions() {
  const entered = deferred<void>();
  const release = deferred<void>();
  let armed = false;
  const exec = vi.fn(async (_command: string, args?: string[]) => {
    if (args?.includes('list-sessions') && armed) {
      armed = false;
      entered.resolve();
      await release.promise;
    }
    return { stdout: '', stderr: '' };
  });
  return { entered, release, arm: () => (armed = true), exec };
}

function startInput(overrides: Partial<TuiAgentStartInput> = {}): TuiAgentStartInput {
  return {
    conversationId: 'conversation-1',
    providerId: 'test',
    cwd: '/workspace',
    sessionId: null,
    model: null,
    initialPrompt: 'hello',
    cols: 120,
    rows: 30,
    ...overrides,
  };
}

/** Holds the first spawn open until `release` resolves; later spawns resolve at once. */
function holdFirstSpawn(spawner: FakePtySpawner) {
  const release = deferred<void>();
  const entered = deferred<void>();
  const original = spawner.spawn.bind(spawner);
  let calls = 0;
  (spawner as PtySpawner).spawn = async (spec) => {
    calls += 1;
    if (calls > 1) return original(spec);
    entered.resolve();
    await release.promise;
    return original(spec);
  };
  return { release, entered };
}

/** A tmux server reduced to the sessions it holds; `exec` answers list and kill commands. */
function fakeTmuxServer() {
  const sessions = new Set<string>();
  const killed: string[] = [];
  let lists = 0;
  const exec = vi.fn(async (_command: string, args?: string[]) => {
    if (args?.includes('list-sessions')) {
      lists += 1;
      return { stdout: [...sessions].map((name) => `${name}\t42\t\n`).join(''), stderr: '' };
    }
    if (args?.[0] === 'kill-session') {
      const name = String(args[2]).slice(1);
      if (!sessions.delete(name)) throw new Error(`can't find session: ${name}`);
      killed.push(name);
    }
    return { stdout: '', stderr: '' };
  });
  return { exec, sessions, killed, listCount: () => lists };
}

describe('TuiAgentsRuntime ending a session whose tmux client is starting', () => {
  const identity = 'project:task:conversation-1';
  const sessionName = makeTmuxSessionName(identity, 'workspace');
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

  function tmuxRuntime(options: Parameters<typeof createRuntime>[0] = {}) {
    const tmux = fakeTmuxServer();
    const warn = vi.fn();
    const created = createRuntime({
      ...options,
      exec: { exec: tmux.exec },
      logger: { ...noopLogger, warn },
    });
    const start = () => created.runtime.startSession(startInput({ tmux: { identity } }));
    return { ...created, tmux, warn, start };
  }

  const endings = [
    ['delete', (runtime: TuiAgentsRuntime) => runtime.deleteSession('conversation-1')],
    ['kill', (runtime: TuiAgentsRuntime) => runtime.killSession('conversation-1')],
    ['stop', (runtime: TuiAgentsRuntime) => runtime.stopSession('conversation-1')],
    [
      'workspace deactivation',
      (runtime: TuiAgentsRuntime) =>
        runtime.deactivateSession('conversation-1', 'workspace-deactivated'),
    ],
  ] as const;

  it.each(endings)('waits for the client to attach on a %s', async (_name, end) => {
    const { runtime, spawner, tmux, start } = tmuxRuntime();
    await start();
    const client = spawner.processes[0]!;

    // The launcher has not created the session yet: looking for it now finds nothing.
    const ending = end(runtime);
    await turn();
    expect(tmux.listCount()).toBe(1);
    expect(client.killCount).toBe(0);

    tmux.sessions.add(sessionName);
    client.emitData('attached');

    await expect(ending).resolves.toEqual(ok(undefined));
    await vi.waitFor(() => expect(tmux.killed).toEqual([sessionName]));
    expect(client.killCount).toBe(1);
    await runtime.deleteSession('conversation-1');
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
    await runtime.dispose();
  });

  it.each(endings)('ends the session of a client still being spawned on a %s', async (_n, end) => {
    const { runtime, spawner, tmux, start } = tmuxRuntime();
    const spawn = holdFirstSpawn(spawner);
    const starting = start();
    await spawn.entered.promise;

    const ending = end(runtime);
    await turn();
    spawn.release.resolve();
    await vi.waitFor(() => expect(spawner.processes).toHaveLength(1));
    await turn();
    const client = spawner.processes[0]!;
    expect(client.killCount).toBe(0);
    tmux.sessions.add(sessionName);
    client.emitData('attached');

    await expect(starting).resolves.toMatchObject({ success: false });
    await expect(ending).resolves.toEqual(ok(undefined));
    await vi.waitFor(() => expect(tmux.killed).toEqual([sessionName]));
    expect(client.killCount).toBe(1);
    await runtime.dispose();
  });

  it('ends the session of a client that exited before it attached', async () => {
    const { runtime, spawner, tmux, start } = tmuxRuntime();
    await start();

    const deleting = runtime.deleteSession('conversation-1');
    tmux.sessions.add(sessionName);
    spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });

    await deleting;
    expect(tmux.killed).toEqual([sessionName]);
    await runtime.dispose();
  });

  it('stops waiting for a client that never attaches', async () => {
    const clock = createManualClock(0);
    const { runtime, spawner, tmux, warn, start } = tmuxRuntime({ clock });
    await start();
    tmux.sessions.add(sessionName);

    const deleting = runtime.deleteSession('conversation-1');
    await turn();
    expect(spawner.processes[0]!.killCount).toBe(0);
    await clock.advanceBy(TMUX_LAUNCH_TIMEOUT_MS);

    await deleting;
    expect(tmux.killed).toEqual([sessionName]);
    expect(spawner.processes[0]!.killCount).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      'TuiAgentsRuntime: tmux client did not attach before its session ended',
      { conversationId: 'conversation-1' }
    );
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
    await runtime.dispose();
  });

  it('starts again only once the stopped launch has ended its session', async () => {
    const { runtime, spawner, tmux, start } = tmuxRuntime();
    await start();
    await runtime.stopSession('conversation-1');
    const restarting = start();
    await turn();
    expect(spawner.processes).toHaveLength(1);

    tmux.sessions.add(sessionName);
    spawner.processes[0]!.emitData('attached');

    await expect(restarting).resolves.toEqual(ok({ outcome: 'started' }));
    expect(tmux.killed).toEqual([sessionName]);
    expect(spawner.processes).toHaveLength(2);
    expect(spawner.processes[1]!.killCount).toBe(0);
    await runtime.dispose();
  });

  it('keeps the session of a launch that fails to spawn, and ends it on delete', async () => {
    const { runtime, spawner, tmux, start } = tmuxRuntime({ clock: createManualClock(0) });
    // Left by an earlier run of the app, which detaches without ending the session.
    tmux.sessions.add(sessionName);
    spawner.failWith = new Error('spawn failed');

    await expect(start()).resolves.toMatchObject({ success: false });
    expect(tmux.killed).toEqual([]);

    // The manual clock never advances, so a delete that waited for the client would hang.
    await runtime.deleteSession('conversation-1');
    expect(tmux.killed).toEqual([sessionName]);
    await runtime.dispose();
  });

  it.each(['attached', 'starting'])(
    'keeps the session when the runtime closes with the client %s',
    async (state) => {
      const { runtime, spawner, tmux, start } = tmuxRuntime({ clock: createManualClock(0) });
      await start();
      tmux.sessions.add(sessionName);
      if (state === 'attached') spawner.processes[0]!.emitData('attached');

      await runtime.dispose();

      expect(spawner.processes[0]!.killCount).toBe(1);
      expect(tmux.killed).toEqual([]);
    }
  );
});

describe('TuiAgentsRuntime', () => {
  it('logs a tmux listing failure while stopping a session', async () => {
    const warn = vi.fn();
    const exec = vi
      .fn()
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    const { runtime, spawner } = createRuntime({
      exec: { exec },
      logger: { ...noopLogger, warn },
    });
    await runtime.startSession(startInput({ tmux: { identity: 'conversation-1' } }));
    spawner.processes[0]!.emitData('attached');

    await expect(runtime.stopSession('conversation-1')).resolves.toMatchObject({ success: true });
    expect(warn).toHaveBeenCalledWith(
      'TuiAgentsRuntime: tmux kill failed',
      expect.objectContaining({ conversationId: 'conversation-1' })
    );
    await runtime.dispose();
  });

  it('cancels a queued start when disposed while the preceding launch is in flight', async () => {
    const spillStarted = deferred<void>();
    const finishSpill = deferred<PromptSpillResult>();
    const { runtime, spawner } = createRuntime({
      spillPrompt: async () => {
        spillStarted.resolve();
        return finishSpill.promise;
      },
    });

    const firstStart = runtime.startSession(startInput());
    await spillStarted.promise;
    const queuedStart = runtime.startSession(startInput());

    await runtime.dispose();
    finishSpill.resolve({ spilled: false, prompt: 'hello', cleanup: async () => {} });

    const [firstResult, queuedResult] = await Promise.all([firstStart, queuedStart]);
    expect(firstResult).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('cancelled') },
    });
    expect(queuedResult).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('cancelled') },
    });
    expect(spawner.processes).toHaveLength(0);
  });

  it('recovers without replaying the prompt and accepts it again on a new start', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { runtime, spawner, agentHost } = createRuntime();
    const input = startInput({ chosenSessionId: 'conversation-1' });
    try {
      await runtime.startSession(input);
      spawner.processes[0]!.emitExit({ exitCode: 0, signal: 'SIGTERM' });
      await vi.advanceTimersByTimeAsync(500);

      expect(spawner.processes).toHaveLength(2);
      expect(agentHost.buildPromptCommand).toHaveBeenLastCalledWith(
        'test',
        expect.objectContaining({ isResuming: false, initialPrompt: undefined })
      );

      await runtime.stopSession(input.conversationId);
      await runtime.startSession(input);
      expect(spawner.processes).toHaveLength(3);
      expect(agentHost.buildPromptCommand).toHaveBeenLastCalledWith(
        'test',
        expect.objectContaining({ isResuming: false, initialPrompt: 'hello' })
      );
    } finally {
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['fresh', 'resume'] as const)(
    'recovers a %s launch using the session id captured after switching sessions',
    async (mode) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const clock = createManualClock();
      const reports = createRecordingConversationLifecycleReporter();
      const { runtime, spawner, agentHost } = createRuntime({
        clock,
        conversationReports: reports,
      });
      try {
        if (mode === 'resume') {
          await runtime.resumeSession(startInput({ sessionId: 'original-session' }));
        } else {
          await runtime.startSession(startInput());
        }
        runtime['agentStates'].applyCanonicalEvent('conversation-1', 'test', {
          kind: 'status',
          type: 'start',
          providerSessionId: 'switched-session',
        });
        expect(reports.providerIds).toEqual([
          { conversationId: 'conversation-1', providerSessionId: 'switched-session' },
        ]);

        // Crash outside the early-resume fallback window.
        await clock.advanceBy(4_000);
        spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
        await vi.advanceTimersByTimeAsync(500);

        expect(spawner.processes).toHaveLength(2);
        expect(agentHost.buildPromptCommand).toHaveBeenLastCalledWith(
          'test',
          expect.objectContaining({
            isResuming: true,
            providerSessionId: 'switched-session',
            initialPrompt: undefined,
          })
        );
        expect(reports.started.at(-1)).toEqual({
          conversationId: 'conversation-1',
          providerSessionId: 'switched-session',
          resumeOutcome: 'loaded',
        });

        // Only an explicit resume still has a prompt awaiting its first fresh launch.
        spawner.processes[1]!.emitExit({ exitCode: 1, signal: null });
        await vi.advanceTimersByTimeAsync(0);
        expect(spawner.processes).toHaveLength(3);
        expect(agentHost.buildPromptCommand).toHaveBeenLastCalledWith(
          'test',
          expect.objectContaining({
            isResuming: false,
            initialPrompt: mode === 'resume' ? 'hello' : undefined,
          })
        );
      } finally {
        await runtime.dispose();
        vi.useRealTimers();
      }
    }
  );

  it('retains stopped output when replacement spawning fails', async () => {
    const { runtime, spawner } = createRuntime();
    await runtime.startSession(startInput());
    spawner.processes[0]!.emitData('retained screen');
    await runtime.stopSession('conversation-1');
    const output = runtime.outputLog({ conversationId: 'conversation-1' });
    const previous = await output.snapshot();
    spawner.failWith = new Error('spawn failed');
    const result = await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    expect(result.success).toBe(false);
    expect(await output.snapshot()).toMatchObject({
      generation: previous.generation,
      sequence: previous.sequence,
      data: previous.data,
    });
    await runtime.dispose();
  });

  it('refreshes a retained Wire output follower when a process is replaced', async () => {
    const { runtime, spawner } = createRuntime();
    await runtime.startSession(startInput());
    spawner.processes[0]!.emitData('original screen');
    const contract = defineContract({ output: tuiAgentsContract.output });
    const wire = createTestWire(contract, { output: (key) => runtime.outputLog(key) });
    let screen = '';
    const replica = new ReplicaLog(
      wire.client.output.handle({ conversationId: 'conversation-1' }),
      {
        store: {
          reset(data) {
            screen = data.text;
          },
          append(chunk) {
            screen += chunk;
          },
        },
      }
    );
    try {
      await replica.ready;
      expect(screen).toBe('original screen');
      await runtime.stopSession('conversation-1');
      expect(screen).toBe('original screen');
      await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
      spawner.processes[1]!.emitData('resumed screen');
      await vi.waitFor(() => expect(screen).toBe('resumed screen'));
      await runtime.deactivateSession('conversation-1', 'workspace');
      await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
      spawner.processes[2]!.emitData('replacement screen');
      await vi.waitFor(() => expect(screen).toBe('replacement screen'));
      spawner.processes[2]!.emitData(' and live output');
      await vi.waitFor(() => expect(screen).toBe('replacement screen and live output'));
    } finally {
      await replica.dispose();
      wire.dispose();
      await runtime.dispose();
    }
  });

  it('keeps the output generation when the first process spawns into an untouched log (#3498)', async () => {
    const { runtime, spawner } = createRuntime();
    const contract = defineContract({ output: tuiAgentsContract.output });
    const wire = createTestWire(contract, { output: (key) => runtime.outputLog(key) });
    const resyncs: unknown[] = [];
    let screen = '';
    // The renderer opens the conversation's output before its agent process exists.
    const replica = new ReplicaLog(
      wire.client.output.handle({ conversationId: 'conversation-1' }),
      {
        instrumentation: { resync: (event) => resyncs.push(event) },
        store: {
          reset(data) {
            screen = data.text;
          },
          append(chunk) {
            screen += chunk;
          },
        },
      }
    );
    try {
      await replica.ready;
      const output = runtime.outputLog({ conversationId: 'conversation-1' });
      const before = await output.snapshot();
      await runtime.startSession(startInput());
      expect((await output.snapshot()).generation).toBe(before.generation);
      spawner.processes[0]!.emitData('Welcome');
      await vi.waitFor(() => expect(screen).toBe('Welcome'));
      expect(resyncs).toEqual([]);
    } finally {
      await replica.dispose();
      wire.dispose();
      await runtime.dispose();
    }
  });

  it('retains a silent session and its output beyond an hour with an attached client', async () => {
    const clock = createManualClock(0);
    const { runtime, spawner } = createRuntime({
      clock,
      lifecycle: { sweepIntervalMs: 61 * 60_000 },
    });
    await runtime.startSession(startInput());
    const output = runtime.outputLog({ conversationId: 'conversation-1' });
    const unsubscribe = await output.subscribe(() => {});
    try {
      spawner.processes[0]!.emitData('previous output\n');
      await clock.advanceBy(61 * 60_000);
      // Drain the asynchronous sweep before checking the negative assertion.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(spawner.processes[0]!.killCount).toBe(0);
      expect(await output.snapshot()).toMatchObject({ data: { text: 'previous output\n' } });
      expect(
        peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1']
      ).toMatchObject({ status: 'running' });
    } finally {
      unsubscribe();
      await runtime.dispose();
    }
  });

  it('keeps an existing output subscriber connected after eviction and explicit resume', async () => {
    const { runtime, spawner } = createRuntime();
    await runtime.startSession(startInput());
    const output = runtime.outputLog({ conversationId: 'conversation-1' });
    const updates = vi.fn();
    const unsubscribe = await output.subscribe(updates);
    try {
      spawner.processes[0]!.emitData('old output');
      await runtime.deactivateSession('conversation-1', 'workspace');
      await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
      spawner.processes[1]!.emitData('resumed output');
      expect(updates).toHaveBeenLastCalledWith(
        expect.objectContaining({
          delta: { chunk: 'resumed output' },
        })
      );
      expect(await output.snapshot()).toMatchObject({ data: { text: 'resumed output' } });
      await runtime.deleteSession('conversation-1');
      unsubscribe();
      expectNoSessionResidue('conversation-1', leakContainers(runtime));
    } finally {
      unsubscribe();
      await runtime.dispose();
    }
  });

  it('starts a clean output run on resume while keeping stopped history until then', async () => {
    const { runtime, spawner } = createRuntime();
    await runtime.startSession(startInput());
    const output = runtime.outputLog({ conversationId: 'conversation-1' });
    spawner.processes[0]!.emitData('old screen');
    const previous = await output.snapshot();
    await runtime.stopSession('conversation-1');
    expect(await output.snapshot()).toMatchObject({
      generation: previous.generation,
      sequence: previous.sequence,
      data: previous.data,
    });
    await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    spawner.processes[1]!.emitData('new screen');
    spawner.processes[0]!.emitData('late output from the retired process');
    expect(await output.snapshot()).toMatchObject({ data: { text: 'new screen' } });
    expect((await output.snapshot()).generation).not.toBe(previous.generation);
    await runtime.dispose();
  });

  it('starts eagerly and output attachment does not spawn', async () => {
    const { runtime, spawner } = createRuntime({ platform: 'linux' });

    await runtime.outputLog({ conversationId: 'conversation-1' }).snapshot();
    expect(spawner.specs).toHaveLength(0);

    await expect(runtime.startSession(startInput())).resolves.toEqual(ok({ outcome: 'started' }));

    expect(spawner.specs).toEqual([
      {
        invocation: {
          kind: 'argv',
          executable: 'agent',
          argv: ['run', 'hello world'],
        },
        cwd: '/workspace',
        env: {
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          TERM_PROGRAM: 'emdash',
          FORCE_HYPERLINK: '1',
          LANG: 'C.UTF-8',
          AGENT: '1',
        },
        cols: 120,
        rows: 30,
      },
    ]);

    await runtime.outputLog({ conversationId: 'conversation-1' }).snapshot();
    expect(spawner.specs).toHaveLength(1);
  });

  describe('UTF-8 locale fallback', () => {
    const localeOf = (env: Record<string, string> | undefined) =>
      Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => /^(LANG|LC_.*)$/.test(key)));

    // The plugin host hands the runtime this allowlisted copy of the host env.
    async function spawnedLocale(
      platform: NodeJS.Platform,
      hostEnv: Record<string, string>,
      providerVars?: Record<string, string>
    ) {
      const { runtime, spawner } = createRuntime({
        platform,
        commandEnv: buildAllowlistedAgentEnv(hostEnv, {
          platform: currentAgentEnvPlatform(platform),
        }),
      });
      await runtime.startSession(startInput({ providerVars }));
      return localeOf(spawner.specs[0]?.env);
    }

    it.each<[string, NodeJS.Platform, Record<string, string>, Record<string, string>]>([
      ['no locale', 'linux', {}, { LANG: 'C.UTF-8' }],
      ['an inherited LANG=POSIX', 'linux', { LANG: 'POSIX' }, { LANG: 'C.UTF-8' }],
      [
        'POSIX in LANG and LC_ALL',
        'linux',
        { LANG: 'POSIX', LC_ALL: 'POSIX' },
        { LANG: 'C.UTF-8' },
      ],
      ['no locale on macOS', 'darwin', {}, { LANG: 'en_US.UTF-8' }],
      ['a UTF-8 LANG', 'linux', { LANG: 'de_DE.UTF-8' }, { LANG: 'de_DE.UTF-8' }],
      ['no locale on Windows', 'win32', {}, {}],
      ['LANG=C on Windows', 'win32', { LANG: 'C' }, { LANG: 'C' }],
    ])('handles %s', async (_name, platform, hostEnv, expected) => {
      await expect(spawnedLocale(platform, hostEnv)).resolves.toEqual(expected);
    });

    it('lets explicit provider env choose another locale', async () => {
      await expect(spawnedLocale('linux', {}, { LANG: 'POSIX' })).resolves.toEqual({
        LANG: 'POSIX',
      });
      await expect(spawnedLocale('linux', { LANG: 'C' }, { LC_ALL: 'C' })).resolves.toEqual({
        LANG: 'C.UTF-8',
        LC_ALL: 'C',
      });
    });
  });

  it('lets provider env override the FORCE_HYPERLINK default', async () => {
    const { runtime, spawner } = createRuntime();

    await runtime.startSession(startInput({ providerVars: { FORCE_HYPERLINK: '0' } }));

    expect(spawner.specs[0]!.env?.FORCE_HYPERLINK).toBe('0');
  });

  it('merges final Windows provider environment overlays case-insensitively', async () => {
    const { runtime, spawner } = createRuntime({
      platform: 'win32',
      commandEnv: { PATH: 'C:\\base' },
    });

    await runtime.startSession(startInput({ providerVars: { Path: 'C:\\override' } }));

    expect(spawner.specs[0]?.env).toMatchObject({ PATH: 'C:\\override' });
    expect(
      Object.keys(spawner.specs[0]?.env ?? {}).filter((key) => key.toLowerCase() === 'path')
    ).toEqual(['PATH']);
  });

  it('launches Windows cmd providers through an explicit cmd wrapper', async () => {
    const command = 'C:\\Program Files\\npm\\provider.cmd';
    const { runtime, spawner } = createRuntime({
      platform: 'win32',
      command,
      commandEnv: {
        PATH: 'C:\\Program Files\\npm',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      },
    });

    await runtime.startSession(startInput({ cwd: 'C:\\workspace' }));

    expect(spawner.specs[0]).toMatchObject({
      invocation: {
        kind: 'windows-command-line',
        executable: 'C:\\Windows\\System32\\cmd.exe',
        rawArguments: expect.stringContaining(command),
      },
      cwd: 'C:\\workspace',
    });
  });

  it('trusts the workspace only when the start input opts in', async () => {
    const trustWorkspace = vi.fn(async () => {});
    const { runtime } = createRuntime({ trustWorkspace });

    await runtime.startSession(startInput());
    expect(trustWorkspace).not.toHaveBeenCalled();

    await runtime.startSession(
      startInput({ conversationId: 'conversation-2', trustWorkspace: true })
    );
    expect(trustWorkspace).toHaveBeenCalledWith(expect.any(Object), {
      workspacePath: '/workspace',
    });
  });

  it('delivers hook events when hook installation fails', async () => {
    const { runtime, spawner } = createRuntime({
      hooks: { kind: 'config', scope: 'global', supportedEvents: ['stop'] },
    });
    vi.spyOn(runtime['hookInstaller'], 'ensureHooksInstalled').mockResolvedValue(false);

    await runtime.startSession(startInput());
    try {
      const env = spawner.specs[0]?.env;
      expect(env).toMatchObject({
        EMDASH_PTY_ID: 'conversation-1',
        EMDASH_HOOK_PORT: expect.stringMatching(/^\d+$/),
        EMDASH_HOOK_NONCE: expect.any(String),
        EMDASH_HOOK_TOKEN: expect.any(String),
      });
      if (!env?.EMDASH_HOOK_PORT || !env.EMDASH_HOOK_NONCE) {
        throw new Error('hook endpoint was not provided');
      }

      const response = await fetch(`http://127.0.0.1:${env.EMDASH_HOOK_PORT}/hook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Emdash-Token': env.EMDASH_HOOK_NONCE,
          'X-Emdash-Pty-Id': 'conversation-1',
          'X-Emdash-Event-Type': 'stop',
        },
        body: '{}',
      });

      expect(response.status).toBe(200);
      expect(peek(runtime.agentStatesLiveModel.get(undefined)!.states.list)).toMatchObject({
        'conversation-1': { status: 'completed' },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it.each([false, true])('answers terminal probes on the host only with tmux=%s', async (tmux) => {
    const { runtime, spawner } = createRuntime();
    const replies = '\x1b[?1;2c\x1b[>0;276;0c\x1bP>|XTerm(380)\x1b\\';
    try {
      await runtime.startSession(
        startInput({ tmux: tmux ? { identity: 'project:task:conversation-1' } : undefined })
      );
      spawner.processes[0]!.emitData('\x1b[c\x1b[>c');
      runtime.sendInput('conversation-1', replies.repeat(4));
      runtime.sendInput('conversation-1', 'hello\r');
      runtime.sendInput('conversation-1', '\x1b[6;10R');
      expect(spawner.processes[0]!.writes).toEqual([
        ...(tmux ? ['\x1b[?1;2c', '\x1b[>0;276;0c'] : []),
        replies.repeat(4),
        'hello\r',
        '\x1b[6;10R',
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it('wraps command execution with shellSetup and tmux', async () => {
    const { runtime, spawner } = createRuntime();

    await runtime.startSession(
      startInput({
        shellSetup: 'source ~/.profile',
        tmux: { identity: 'project:task:conversation-1' },
      })
    );

    const { invocation } = spawner.specs[0]!;
    expect(invocation.kind).toBe('argv');
    if (invocation.kind !== 'argv') throw new Error('Expected argv invocation');
    expect(invocation.executable).toBe('/bin/sh');
    expect(invocation.argv[0]).toBe('-c');
    expect(invocation.argv[1]).toContain('/bin/bash -lc');
    expect(invocation.argv[1]).toContain('tmux -u attach-session');
    expect(invocation.argv[1]).toMatch(/workspace-[a-f0-9]{10}/u);
    expect(invocation.argv[1]).toContain(
      'source ~/.profile\ncase $? in 0) ;; *) exit $? ;; esac\nagent run'
    );
    expect(invocation.argv[1]).toContain('hello world');
  });

  it('publishes tmux-backed sessions with tmux state', async () => {
    const { runtime } = createRuntime();
    const input = startInput({ tmux: { identity: 'project:task:conversation-1' } });
    try {
      await expect(runtime.startSession(input)).resolves.toMatchObject({ success: true });
      expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toMatchObject({
        'conversation-1': { tmux: true },
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('resolves a readable metadata-backed tmux session from its stable identity', async () => {
    const { runtime, spawner, exec } = createRuntime();

    await runtime.startSession(
      startInput({
        cwd: '/workspace/Fix login',
        tmux: { identity: 'project:task:conversation-1' },
      })
    );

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
  });

  it('resolves the Windows default shell, applies setup, and removes tmux intent', async () => {
    const { runtime, spawner, exec } = createRuntime({ platform: 'win32' });

    await runtime.startSession(
      startInput({
        cwd: 'C:\\workspace',
        shellSetup: 'set READY=1',
        tmux: { identity: 'must-not-run' },
      })
    );

    expect(spawner.specs[0]).toMatchObject({
      invocation: {
        kind: 'windows-command-line',
        executable: 'C:\\Windows\\System32\\cmd.exe',
        rawArguments: expect.stringContaining('/e:ON /v:OFF /d /c set READY=1|| exit&'),
      },
    });
    const windowsInvocation = spawner.specs[0]!.invocation;
    expect(
      windowsInvocation.kind === 'windows-command-line' ? windowsInvocation.rawArguments : ''
    ).not.toContain('tmux');
    runtime.sendInput('conversation-1', '\x1b[?1;2c');
    expect(spawner.processes[0]!.writes).toEqual(['\x1b[?1;2c']);
    await runtime.reconcile();
    await runtime.dispose();
    expect(exec.exec).not.toHaveBeenCalled();
  });

  it('attaches to an already running session without replacing config', async () => {
    const { runtime, spawner, agentHost } = createRuntime();

    await expect(runtime.startSession(startInput({ initialPrompt: 'first' }))).resolves.toEqual(
      ok({ outcome: 'started' })
    );
    await expect(
      runtime.resumeSession(
        startInput({ initialPrompt: 'second', sessionId: 'provider-session', cols: 90 })
      )
    ).resolves.toEqual(ok({ outcome: 'attached' }));

    expect(spawner.specs).toHaveLength(1);
    expect(agentHost.buildPromptCommand).toHaveBeenCalledTimes(1);
    expect(spawner.specs[0]!.cols).toBe(120);
  });

  it('returns a typed spawn failure when the PTY cannot be created', async () => {
    const { runtime, spawner } = createRuntime();
    spawner.failWith = new Error('spawn failed');

    const result = await runtime.startSession(startInput());

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatchObject({
        type: 'spawn-failed',
        conversationId: 'conversation-1',
        message: 'Error: spawn failed',
      });
    }
    expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toMatchObject({
      'conversation-1': { status: 'exited' },
    });
  });

  it('spills large prompts inside the Host runtime and cleans them when stopped', async () => {
    const cleanup = vi.fn(async () => undefined);
    const spillPrompt = vi.fn(async () => ({
      prompt: 'Read /host/tmp/task-context.md and complete the task.',
      spilled: true,
      cleanup,
    }));
    const { runtime, agentHost } = createRuntime({ spillPrompt });
    const largePrompt = 'x'.repeat(20_000);

    await runtime.startSession(startInput({ initialPrompt: largePrompt }));

    expect(spillPrompt).toHaveBeenCalledWith(largePrompt);
    expect(agentHost.buildPromptCommand).toHaveBeenCalledWith(
      'test',
      expect.objectContaining({
        initialPrompt: 'Read /host/tmp/task-context.md and complete the task.',
      })
    );

    await runtime.stopSession('conversation-1');
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('stops and deletes sessions while cleaning up tmux', async () => {
    const identity = 'project:task:conversation-1';
    const sessionName = makeTmuxSessionName(identity, 'workspace');
    const encodedIdentity = Buffer.from(JSON.stringify({ version: 1, identity }), 'utf8').toString(
      'base64url'
    );
    const exec = vi.fn(async () => ({
      stdout: `${sessionName}\t42\tv1:${encodedIdentity}\n`,
      stderr: '',
    }));
    const { runtime, spawner } = createRuntime({ exec: { exec } });

    await runtime.startSession(startInput({ tmux: { identity } }));
    spawner.processes[0]!.emitData('attached');
    await runtime.stopSession('conversation-1');

    expect(spawner.processes[0]!.killCount).toBeGreaterThan(0);
    await vi.waitFor(() => {
      expect(exec).toHaveBeenCalledWith('tmux', ['kill-session', '-t', `=${sessionName}`], {
        timeout: TMUX_COMMAND_TIMEOUT_MS,
      });
    });

    await runtime.startSession(startInput({ tmux: { identity } }));
    spawner.processes[1]!.emitData('attached');
    exec.mockClear();
    await runtime.deleteSession('conversation-1');
    await vi.waitFor(() =>
      expect(exec).toHaveBeenCalledWith('tmux', ['kill-session', '-t', `=${sessionName}`], {
        timeout: TMUX_COMMAND_TIMEOUT_MS,
      })
    );
  });

  it('falls back to a fresh session when resume exits immediately', async () => {
    const { runtime, spawner, agentHost } = createRuntime();

    const result = await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    expect(result).toEqual(ok({ outcome: 'resumed' }));

    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });

    await vi.waitFor(() => {
      expect(spawner.specs).toHaveLength(2);
    });
    expect(agentHost.buildPromptCommand).toHaveBeenNthCalledWith(
      1,
      'test',
      expect.objectContaining({ isResuming: true, initialPrompt: undefined })
    );
    expect(agentHost.buildPromptCommand).toHaveBeenNthCalledWith(
      2,
      'test',
      expect.objectContaining({ isResuming: false, initialPrompt: 'hello' })
    );
  });

  it('deactivates idle sessions after the configured output inactivity period', async () => {
    const clock = createManualClock(0);
    const { runtime } = createRuntime({
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 1_100 },
    });

    await runtime.startSession(startInput());

    await clock.advanceBy(1_200);

    await vi.waitFor(() => {
      expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toEqual({});
    });
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
  });

  it('idle sweep skips the tmux spawn when no sessions are tracked', async () => {
    const clock = createManualClock(0);
    const exec = vi.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
    createRuntime({
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 1_100 },
      exec: { exec },
    });

    await clock.advanceBy(1_200);

    expect(exec).not.toHaveBeenCalled();
  });

  it('uses batched tmux activity to keep detached tmux sessions active', async () => {
    const clock = createManualClock(1_000_000);
    const exec = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const { runtime, spawner } = createRuntime({
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 1_100 },
      exec: { exec },
    });

    const identity = 'project:task:conversation-1';
    const readableName = makeTmuxSessionName(identity, 'workspace');
    exec.mockResolvedValue({
      stdout: `${readableName}\t${Math.floor(clock.now() / 1000)}\t\n`,
      stderr: '',
    });
    await runtime.startSession(startInput({ tmux: { identity } }));

    await clock.advanceBy(1_200);
    // Drain the asynchronous sweep before checking the negative assertion.
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(exec).toHaveBeenCalledWith(
      'tmux',
      ['-u', 'list-sessions', '-F', '#{session_name}\t#{session_activity}\t#{@emdash_identity}'],
      { timeout: TMUX_COMMAND_TIMEOUT_MS }
    );
    expect(spawner.processes[0]!.killCount).toBe(0);
    expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toHaveProperty(
      'conversation-1'
    );
  });

  it('reconciles active intents only when their tmux session exists', async () => {
    const identity = 'project:task:conversation-1';
    const legacyName = makeLegacyTmuxSessionName(identity);
    const intents = createMemorySessionIntentStore();
    await intents.saveActive({
      conversationId: 'conversation-1',
      sessionId: 'provider-session',
      payload: {
        ...startInput({ sessionId: 'provider-session' }),
        tmuxSessionName: legacyName,
      },
    });
    const exec = vi.fn(() =>
      Promise.resolve({
        stdout: `${legacyName}\t42\t\n`,
        stderr: '',
      })
    );
    const { runtime, spawner } = createRuntime({
      intents,
      exec: { exec },
    });

    await runtime.reconcile();

    expect(spawner.specs).toHaveLength(1);
    expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toHaveProperty(
      'conversation-1'
    );
  });

  it('suspends active intents when their tmux session is missing', async () => {
    const intents = createMemorySessionIntentStore();
    await intents.saveActive({
      conversationId: 'conversation-1',
      payload: { ...startInput(), tmuxSessionName: makeLegacyTmuxSessionName('missing') },
    });
    const { runtime } = createRuntime({ intents });

    await runtime.reconcile();

    expect(intents.snapshot()[0]).toMatchObject({
      conversationId: 'conversation-1',
      status: 'suspended',
      suspendedCause: 'process-lost',
    });
  });

  it('stopSession retains scrollback, stays sweep-inert, and remains resumable', async () => {
    const clock = createManualClock(0);
    const { runtime, spawner } = createRuntime({
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 1_100 },
    });

    await runtime.startSession(startInput());
    spawner.processes[0]!.emitData('scrollback line\n');
    await runtime.stopSession('conversation-1');

    const list = peek(runtime.sessionsLiveModel.get(undefined)!.states.list);
    expect(list['conversation-1']).toMatchObject({ status: 'exited' });
    const snapshot = await runtime.outputLog({ conversationId: 'conversation-1' }).snapshot();
    expect(JSON.stringify(snapshot)).toContain('scrollback line');

    // The stopped config tombstone keeps the key sweep-inert: nothing is evicted, even once
    // the output is older than the 60 s busy window.
    await clock.advanceBy(62_000);
    // Drain the asynchronous sweep before checking the negative assertion.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(
      peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1']
    ).toBeDefined();

    await expect(runtime.startSession(startInput())).resolves.toEqual(ok({ outcome: 'started' }));
    expect(spawner.processes).toHaveLength(2);
  });

  it('deleteSession evicts a running session without leaking per-key state', async () => {
    const { runtime, spawner } = createRuntime();

    await runtime.startSession(startInput());
    spawner.processes[0]!.emitData('output\n');

    await runtime.deleteSession('conversation-1');

    expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toEqual({});
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
  });

  it.each(['deleteSession', 'killSession', 'deactivateSession'] as const)(
    'ignores a late PTY after %s cancels its pending spawn and the session restarts',
    async (method) => {
      const reports = createRecordingConversationLifecycleReporter();
      const { runtime, spawner, agentHost } = createRuntime({ conversationReports: reports });
      const unsubscribe = await runtime
        .outputLog({ conversationId: 'conversation-1' })
        .subscribe(() => {});
      const release = deferred<void>();
      const late = new FakePtyProcess(99, { exitOnKill: false });
      const spawn = spawner.spawn.bind(spawner);
      const pendingSpawner: PtySpawner = spawner;
      pendingSpawner.spawn = async (spec) => {
        if (spawner.processes.length > 0) return spawn(spec);
        spawner.processes.push(late);
        await release.promise;
        return late;
      };

      const first = runtime.startSession(startInput());
      await vi.waitFor(() => expect(spawner.processes).toHaveLength(1));
      await (method === 'deactivateSession'
        ? runtime.deactivateSession('conversation-1', 'workspace')
        : runtime[method]('conversation-1'));
      release.resolve();
      expect((await first).success).toBe(false);

      // Hold the restart after it claims its generation, before it spawns.
      const command = deferred<void>();
      const buildPromptCommand = vi.mocked(agentHost.buildPromptCommand);
      const buildCommand = buildPromptCommand.getMockImplementation()!;
      buildPromptCommand.mockImplementationOnce(async (...args) => {
        await command.promise;
        return buildCommand(...args);
      });
      const second = runtime.startSession(startInput());
      await vi.waitFor(() => expect(buildPromptCommand).toHaveBeenCalledTimes(2));
      const ended = reports.ended.length;

      late.emitData('stale output');
      late.emitExit({ exitCode: 0, signal: null });

      const list = peek(runtime.sessionsLiveModel.get(undefined)!.states.list);
      expect(list['conversation-1']).toMatchObject({ status: 'starting' });
      const snapshot = await runtime.outputLog({ conversationId: 'conversation-1' }).snapshot();
      expect(JSON.stringify(snapshot)).not.toContain('stale output');
      expect(reports.ended).toHaveLength(ended);
      command.resolve();
      await expect(second).resolves.toEqual(ok({ outcome: 'started' }));
      unsubscribe();
      await runtime.dispose();
    }
  );

  it('aborts reconcile without suspending intents when the tmux listing fails', async () => {
    const intents = createMemorySessionIntentStore();
    await intents.saveActive({
      conversationId: 'conversation-1',
      payload: { ...startInput(), tmuxSessionName: makeLegacyTmuxSessionName('legacy') },
    });
    const exec = vi.fn(() => Promise.reject(new Error('tmux unavailable')));
    const { runtime, spawner } = createRuntime({ intents, exec: { exec } });

    await runtime.reconcile();

    expect(spawner.specs).toHaveLength(0);
    expect(intents.snapshot()[0]).toMatchObject({
      conversationId: 'conversation-1',
      status: 'active',
    });
  });

  it('removes persisted TUI intent when a session is killed', async () => {
    const intents = createMemorySessionIntentStore();
    const { runtime, spawner } = createRuntime({ intents });

    await runtime.startSession(startInput({ tmux: { identity: 'project:task:conversation-1' } }));
    spawner.processes[0]!.emitData('attached');
    await vi.waitFor(() => expect(intents.snapshot()).toHaveLength(1));

    await runtime.killSession('conversation-1');

    expect(spawner.processes[0]!.killCount).toBeGreaterThan(0);
    await vi.waitFor(() => expect(intents.snapshot()).toEqual([]));
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
  });

  it('resolves dispose only after background intent writes settle', async () => {
    const intents = createMemorySessionIntentStore();
    const entered = deferred<void>();
    const finish = deferred<void>();
    const saveActive = intents.saveActive.bind(intents);
    vi.spyOn(intents, 'saveActive').mockImplementationOnce(async (intent) => {
      entered.resolve();
      await finish.promise;
      return saveActive(intent);
    });
    const { runtime } = createRuntime({ intents });
    const order: string[] = [];
    await runtime.startSession(startInput());
    await entered.promise;
    const disposing = runtime.dispose().then(() => order.push('disposed'));
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      order.push('released');
    } finally {
      finish.resolve();
      await disposing;
    }
    expect(order).toEqual(['released', 'disposed']);
    expect(intents.snapshot()).toHaveLength(1);
  });

  describe('view sizes (#3585)', () => {
    /** The app's view subscribes to the conversation's output before it sends any size. */
    function attachView(runtime: TuiAgentsRuntime) {
      return runtime.outputLog({ conversationId: 'conversation-1' }).subscribe(() => {});
    }
    function viewSizes(runtime: TuiAgentsRuntime) {
      return (runtime as unknown as RuntimeInternals).viewSizes;
    }
    function gatedSpill() {
      const spillStarted = deferred<void>();
      const finishSpill = deferred<PromptSpillResult>();
      return {
        spillStarted,
        finish: () =>
          finishSpill.resolve({ spilled: false, prompt: 'hello', cleanup: async () => {} }),
        spillPrompt: async () => {
          spillStarted.resolve();
          return finishSpill.promise;
        },
      };
    }

    it('spawns at a size the view sent while the launch was preparing', async () => {
      const spill = gatedSpill();
      const { runtime, spawner } = createRuntime({ spillPrompt: spill.spillPrompt });
      try {
        await attachView(runtime);
        const starting = runtime.startSession(startInput({ cols: 138, rows: 81 }));
        await spill.spillStarted.promise;

        expect(runtime.resize('conversation-1', 142, 44)).toEqual(ok(undefined));
        expect(runtime.resize('conversation-1', 142, 45)).toEqual(ok(undefined));
        spill.finish();
        await expect(starting).resolves.toEqual(ok({ outcome: 'started' }));

        expect(spawner.specs[0]).toMatchObject({ cols: 142, rows: 45 });
        expect(spawner.processes[0]!.resizes).toEqual([]);
        expect(
          peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1']
        ).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
      }
    });

    it('resizes the PTY to a size the view sent while it was spawning', async () => {
      const { runtime, spawner } = createRuntime();
      const spawnStarted = deferred<void>();
      const finishSpawn = deferred<void>();
      const spawn = spawner.spawn.bind(spawner);
      // The runtime awaits a spawn, so it may resolve later than the fake's.
      (spawner as PtySpawner).spawn = async (spec) => {
        spawnStarted.resolve();
        await finishSpawn.promise;
        return spawn(spec);
      };
      try {
        await attachView(runtime);
        const starting = runtime.startSession(startInput({ cols: 138, rows: 81 }));
        await spawnStarted.promise;

        expect(runtime.resize('conversation-1', 142, 45)).toEqual(ok(undefined));
        finishSpawn.resolve();
        await expect(starting).resolves.toEqual(ok({ outcome: 'started' }));

        expect(spawner.specs[0]).toMatchObject({ cols: 138, rows: 81 });
        expect(spawner.processes[0]!.resizes).toEqual([{ cols: 142, rows: 45 }]);
        expect(
          peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1']
        ).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
      }
    });

    it('spawns at a size a view sent before the start was requested', async () => {
      const { runtime, spawner } = createRuntime();
      try {
        await attachView(runtime);
        expect(runtime.resize('conversation-1', 142, 45)).toEqual(ok(undefined));
        await runtime.startSession(startInput({ cols: 138, rows: 81 }));

        expect(spawner.specs[0]).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
      }
    });

    it('restarts a stopped session at the size the view sent while it was stopped', async () => {
      const { runtime, spawner } = createRuntime();
      try {
        await runtime.startSession(startInput({ cols: 138, rows: 81 }));
        await runtime.stopSession('conversation-1');
        expect(runtime.resize('conversation-1', 142, 45)).toEqual(ok(undefined));
        await runtime.resumeSession(startInput({ cols: 138, rows: 81, sessionId: 'provider' }));

        expect(spawner.specs[1]).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
      }
    });

    it('keeps the view size across a stop and start', async () => {
      const { runtime, spawner } = createRuntime();
      try {
        await runtime.startSession(startInput({ cols: 138, rows: 81 }));
        runtime.resize('conversation-1', 142, 45);
        await runtime.stopSession('conversation-1');
        await runtime.startSession(startInput({ cols: 138, rows: 81 }));

        expect(spawner.specs[1]).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
      }
    });

    it('respawns a crashed agent at the size the view sent', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const clock = createManualClock();
      const { runtime, spawner } = createRuntime({ clock });
      try {
        await runtime.startSession(startInput({ cols: 138, rows: 81 }));
        runtime.resize('conversation-1', 142, 45);
        await clock.advanceBy(4_000);
        spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
        await vi.advanceTimersByTimeAsync(500);

        expect(spawner.specs[1]).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
        vi.useRealTimers();
      }
    });

    it('starts the fresh fallback of an early-exiting resume at the size the view sent', async () => {
      const { runtime, spawner } = createRuntime({ clock: createManualClock() });
      try {
        await runtime.resumeSession(startInput({ cols: 138, rows: 81, sessionId: 'expired' }));
        runtime.resize('conversation-1', 142, 45);
        spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
        for (let i = 0; i < 5 && spawner.specs.length < 2; i += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }

        expect(spawner.specs[1]).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
      }
    });

    it('retries a failed spawn at the size the view sent', async () => {
      const { runtime, spawner } = createRuntime();
      try {
        await attachView(runtime);
        runtime.resize('conversation-1', 142, 45);
        spawner.failWith = new Error('spawn failed');
        expect((await runtime.startSession(startInput({ cols: 138, rows: 81 }))).success).toBe(
          false
        );
        spawner.failWith = null;
        await runtime.startSession(startInput({ cols: 138, rows: 81 }));

        expect(spawner.specs[0]).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
      }
    });

    it('restarts a killed agent at a size sent while the kill was still cleaning up', async () => {
      const tmuxList = gatedTmuxListSessions();
      const { runtime, spawner } = createRuntime({ exec: { exec: tmuxList.exec } });
      const tmux = { identity: 'proj:task:conversation-1' };
      try {
        await attachView(runtime);
        await runtime.startSession(startInput({ tmux, cols: 138, rows: 81 }));
        spawner.processes[0]!.emitData('attached');
        tmuxList.arm();
        const killing = runtime.killSession('conversation-1');
        await tmuxList.entered.promise;
        const restarting = runtime.startSession(startInput({ tmux, cols: 138, rows: 81 }));
        expect(runtime.resize('conversation-1', 142, 45)).toEqual(ok(undefined));
        tmuxList.release.resolve();
        await killing;
        await expect(restarting).resolves.toEqual(ok({ outcome: 'started' }));

        expect(spawner.specs[1]).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
      }
    });

    it('forgets the size when the conversation is deleted', async () => {
      const spill = gatedSpill();
      const { runtime, spawner } = createRuntime({ spillPrompt: spill.spillPrompt });
      try {
        const detach = await attachView(runtime);
        const starting = runtime.startSession(startInput());
        await spill.spillStarted.promise;
        expect(runtime.resize('conversation-1', 142, 45)).toEqual(ok(undefined));
        const deleting = runtime.deleteSession('conversation-1');
        spill.finish();
        await Promise.all([starting, deleting]);

        expect(viewSizes(runtime).has('conversation-1')).toBe(false);
        expect(spawner.processes).toHaveLength(0);
        detach();
        expectNoSessionResidue('conversation-1', leakContainers(runtime));
      } finally {
        await runtime.dispose();
      }
    });

    it('refuses a late size for a deleted conversation while its cancelled launch settles', async () => {
      const spill = gatedSpill();
      const { runtime } = createRuntime({ spillPrompt: spill.spillPrompt });
      try {
        const starting = runtime.startSession(startInput());
        await spill.spillStarted.promise;
        await runtime.deleteSession('conversation-1');
        expect(runtime.resize('conversation-1', 142, 45)).toEqual(
          err({ type: 'not-found', conversationId: 'conversation-1' })
        );
        spill.finish();
        await starting;

        expectNoSessionResidue('conversation-1', leakContainers(runtime));
      } finally {
        await runtime.dispose();
      }
    });

    // The prompt step works on the launch plan, so a launch has its session while the prompt is
    // prepared: a stop then keeps a stopped session, as at any later point, and its size goes
    // with that session.
    it('forgets a size from a view that detaches before any start', async () => {
      const { runtime } = createRuntime();
      const detach = await attachView(runtime);
      expect(runtime.resize('conversation-1', 142, 45)).toEqual(ok(undefined));
      detach();

      expectNoSessionResidue('conversation-1', leakContainers(runtime));
      await runtime.dispose();
    });

    it('forgets view sizes when disposed', async () => {
      const { runtime } = createRuntime();
      await attachView(runtime);
      expect(runtime.resize('conversation-1', 142, 45)).toEqual(ok(undefined));
      await runtime.dispose();

      expect(viewSizes(runtime).size).toBe(0);
    });

    it('ignores sizes a terminal cannot have', async () => {
      const { runtime, spawner } = createRuntime();
      try {
        await attachView(runtime);
        const invalid: Array<[number, number]> = [
          [0, 45],
          [-1, 45],
          [142, 0],
          [65_536, 45],
          [142.5, 45],
          [Number.NaN, 45],
        ];
        for (const [cols, rows] of invalid) runtime.resize('conversation-1', cols, rows);
        await runtime.startSession(startInput({ cols: 138, rows: 81 }));
        for (const [cols, rows] of invalid) runtime.resize('conversation-1', cols, rows);

        expect(spawner.specs[0]).toMatchObject({ cols: 138, rows: 81 });
        expect(spawner.processes[0]!.resizes).toEqual([]);
        expect(viewSizes(runtime).has('conversation-1')).toBe(false);
      } finally {
        await runtime.dispose();
      }
    });

    it.each([
      ['killed', (runtime: TuiAgentsRuntime) => runtime.killSession('conversation-1')],
      [
        'deactivated by a workspace teardown',
        (runtime: TuiAgentsRuntime) =>
          runtime.deactivateSession('conversation-1', 'workspace-deactivated'),
      ],
    ])('forgets the size once a session its view left is %s', async (_name, evict) => {
      const { runtime } = createRuntime();
      try {
        const detach = await attachView(runtime);
        await runtime.startSession(startInput());
        runtime.resize('conversation-1', 142, 45);
        detach();
        expect(viewSizes(runtime).has('conversation-1')).toBe(true);
        await evict(runtime);

        expect(viewSizes(runtime).has('conversation-1')).toBe(false);
      } finally {
        await runtime.dispose();
      }
    });

    it('forgets the size once the idle sweep evicts a session its view left', async () => {
      const clock = createManualClock(0);
      const { runtime } = createRuntime({
        clock,
        lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 1_100 },
      });
      try {
        const detach = await attachView(runtime);
        await runtime.startSession(startInput());
        runtime.resize('conversation-1', 142, 45);
        detach();
        await clock.advanceBy(1_200);
        for (let i = 0; i < 20 && viewSizes(runtime).has('conversation-1'); i += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }

        expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toEqual({});
        expect(viewSizes(runtime).has('conversation-1')).toBe(false);
      } finally {
        await runtime.dispose();
      }
    });

    it('keeps the size of a killed session while its view is still attached', async () => {
      const { runtime, spawner } = createRuntime();
      try {
        await attachView(runtime);
        await runtime.startSession(startInput({ cols: 138, rows: 81 }));
        runtime.resize('conversation-1', 142, 45);
        await runtime.killSession('conversation-1');
        await runtime.resumeSession(startInput({ cols: 138, rows: 81, sessionId: 'provider' }));

        expect(spawner.specs[1]).toMatchObject({ cols: 142, rows: 45 });
      } finally {
        await runtime.dispose();
      }
    });

    it('forgets a size sent while a delete was still cleaning up', async () => {
      const tmuxList = gatedTmuxListSessions();
      const { runtime, spawner } = createRuntime({ exec: { exec: tmuxList.exec } });
      try {
        await runtime.startSession(startInput({ tmux: { identity: 'proj:task:conversation-1' } }));
        spawner.processes[0]!.emitData('attached');
        tmuxList.arm();
        const deleting = runtime.deleteSession('conversation-1');
        await tmuxList.entered.promise;
        expect(runtime.resize('conversation-1', 142, 45)).toEqual(ok(undefined));
        tmuxList.release.resolve();
        await deleting;

        expectNoSessionResidue('conversation-1', leakContainers(runtime));
      } finally {
        await runtime.dispose();
      }
    });

    it('forgets the size once the view has left a stopped launch and the session is deleted', async () => {
      const spill = gatedSpill();
      const { runtime } = createRuntime({ spillPrompt: spill.spillPrompt });
      try {
        const detach = await attachView(runtime);
        const starting = runtime.startSession(startInput());
        await spill.spillStarted.promise;
        runtime.resize('conversation-1', 142, 45);
        await runtime.stopSession('conversation-1');
        detach();
        spill.finish();
        await starting;
        await runtime.deleteSession('conversation-1');

        expect(viewSizes(runtime).has('conversation-1')).toBe(false);
      } finally {
        await runtime.dispose();
      }
    });

    it('forgets the size when a workspace teardown cancels a queued start the view left', async () => {
      const spill = gatedSpill();
      const { runtime } = createRuntime({ spillPrompt: spill.spillPrompt });
      try {
        const detach = await attachView(runtime);
        const first = runtime.startSession(startInput());
        await spill.spillStarted.promise;
        const queued = runtime.startSession(startInput());
        runtime.resize('conversation-1', 142, 45);
        detach();
        const teardown = runtime.deactivateSession('conversation-1', 'workspace-deactivated');
        spill.finish();
        await Promise.all([first, queued, teardown]);

        expectNoSessionResidue('conversation-1', leakContainers(runtime));
      } finally {
        await runtime.dispose();
      }
    });

    it('reports not-found for a conversation with no session or view', async () => {
      const { runtime } = createRuntime();
      expect(runtime.resize('conversation-1', 142, 45)).toEqual(
        err({ type: 'not-found', conversationId: 'conversation-1' })
      );
      await runtime.dispose();
    });

    it('resizes a running PTY directly', async () => {
      const { runtime, spawner } = createRuntime();
      try {
        await runtime.startSession(startInput());
        expect(runtime.resize('conversation-1', 100, 40)).toEqual(ok(undefined));
        expect(spawner.processes[0]!.resizes).toEqual([{ cols: 100, rows: 40 }]);
      } finally {
        await runtime.dispose();
      }
    });
  });
});

describe('TuiAgentsRuntime git credential channels', () => {
  function credentialRuntime(options: Parameters<typeof createRuntime>[0] = {}) {
    const released: string[] = [];
    const created = createRuntime({
      ...options,
      releaseGitCredentialChannel: async (nonce) => {
        released.push(nonce);
      },
    });
    return { ...created, released };
  }

  function withChannel(nonce: string, overrides: Partial<TuiAgentStartInput> = {}) {
    return startInput({
      gitCredentials: {
        mode: 'effective-account',
        channel: { port: 4000, nonce },
        hosts: ['github.com'],
      },
      ...overrides,
    });
  }

  it('keeps a live session on its channel and releases one it did not start with', async () => {
    const { runtime, spawner, released } = credentialRuntime();
    await runtime.startSession(withChannel('channel-1'));

    await runtime.startSession(withChannel('channel-1'));
    await runtime.resumeSession(withChannel('channel-2', { sessionId: 'provider-session' }));

    expect(spawner.processes).toHaveLength(1);
    expect(spawner.specs[0]!.env?.EMDASH_GIT_CREDENTIAL_NONCE).toBe('channel-1');
    expect(released).toEqual(['channel-2']);
    await runtime.dispose();
  });

  it('releases the channel when the session is stopped, and holds the next on resume', async () => {
    const { runtime, released } = credentialRuntime();
    await runtime.startSession(withChannel('channel-1'));

    await runtime.stopSession('conversation-1');
    await runtime.resumeSession(withChannel('channel-2', { sessionId: 'provider-session' }));
    await runtime.deleteSession('conversation-1');

    expect(released).toEqual(['channel-1', 'channel-2']);
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
    await runtime.dispose();
  });

  it('keeps the channel across an unexpected-exit respawn and releases it on the final exit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = createManualClock();
    const { runtime, spawner, released } = credentialRuntime({ clock });
    try {
      await runtime.startSession(withChannel('channel-1'));
      await clock.advanceBy(4_000);
      spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
      await vi.advanceTimersByTimeAsync(500);

      expect(spawner.processes).toHaveLength(2);
      expect(spawner.specs[1]!.env?.EMDASH_GIT_CREDENTIAL_NONCE).toBe('channel-1');
      expect(released).toEqual([]);

      spawner.processes[1]!.emitExit({ exitCode: 0, signal: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(released).toEqual(['channel-1']);
    } finally {
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps the channel for a queued start when the start ahead of it fails', async () => {
    const { runtime, spawner, released } = credentialRuntime();
    const spawn = spawner.spawn.bind(spawner);
    let spawns = 0;
    spawner.spawn = (spec) => {
      spawns += 1;
      if (spawns === 1) throw new Error('spawn failed');
      return spawn(spec);
    };

    const results = await Promise.all([
      runtime.startSession(withChannel('channel-1')),
      runtime.startSession(withChannel('channel-1')),
    ]);

    expect(results.map((result) => result.success)).toEqual([false, true]);
    expect(released).toEqual([]);
    await runtime.deleteSession('conversation-1');
    expect(released).toEqual(['channel-1']);
    await runtime.dispose();
  });

  it('keeps a tmux session on its channel when the client exits and reattaches', async () => {
    const { runtime, spawner, released } = credentialRuntime();
    const tmux = { identity: 'project:task:conversation-1' };
    await runtime.startSession(withChannel('channel-1', { tmux }));

    // A detach ends the client, not the agent running inside tmux.
    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
    await runtime.startSession(withChannel('channel-1', { tmux }));
    expect(spawner.processes).toHaveLength(2);
    expect(released).toEqual([]);
    spawner.processes[1]!.emitData('attached');

    await runtime.deleteSession('conversation-1');
    expect(released).toEqual(['channel-1']);
    await runtime.dispose();
  });

  it('releases the channel when an unexpected-exit respawn fails to spawn', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const clock = createManualClock();
    const { runtime, spawner, released } = credentialRuntime({ clock });
    try {
      await runtime.startSession(withChannel('channel-1'));
      await clock.advanceBy(4_000);
      spawner.failWith = new Error('spawn failed');
      spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
      await vi.advanceTimersByTimeAsync(500);

      expect(spawner.processes).toHaveLength(1);
      expect(released).toEqual(['channel-1']);
    } finally {
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('releases the channel of a session that fails to spawn', async () => {
    const { runtime, spawner, released } = credentialRuntime();
    spawner.failWith = new Error('spawn failed');

    await runtime.startSession(withChannel('channel-1'));

    expect(released).toEqual(['channel-1']);
    await runtime.dispose();
  });
});

// Property conv.sole-writer / spec §7.4: session facts (spawn, hook-captured provider id,
// activity, end, resume outcome) flow from the TUI runtime into the conversation index via
// lifecycle reports.
describe('TuiAgentsRuntime conversation lifecycle reports', () => {
  it('reports a fresh session start with no provider session id and no resume outcome', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime } = createRuntime({ conversationReports: reports });

    await runtime.startSession(startInput());

    expect(reports.started).toEqual([
      { conversationId: 'conversation-1', providerSessionId: null, resumeOutcome: null },
    ]);
  });

  it('reports the caller-declared emdash-chosen handle on a fresh spawn (spec §3.1)', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime } = createRuntime({ conversationReports: reports });

    await runtime.startSession(startInput({ chosenSessionId: 'conversation-1' }));

    expect(reports.started).toEqual([
      {
        conversationId: 'conversation-1',
        providerSessionId: 'conversation-1',
        resumeOutcome: null,
      },
    ]);
  });

  it("reports 'loaded' on resume and 'replaced-by-new' when the resume spawn exits early", async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime, spawner } = createRuntime({ conversationReports: reports });

    await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    expect(reports.started).toEqual([
      {
        conversationId: 'conversation-1',
        providerSessionId: 'provider-session',
        resumeOutcome: 'loaded',
      },
    ]);

    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
    await vi.waitFor(() => {
      expect(reports.started).toHaveLength(2);
    });
    expect(reports.started[1]).toEqual({
      conversationId: 'conversation-1',
      providerSessionId: null,
      resumeOutcome: 'replaced-by-new',
    });
  });

  it('reports hook-captured provider session ids through the id-changed callback', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime } = createRuntime({ conversationReports: reports });
    await runtime.startSession(startInput());

    // The hook server -> pipeline chain needs a live HTTP round-trip, so drive the state
    // seam it lands on directly; the runtime's constructor callback is what is under test.
    runtime['agentStates'].setProviderSessionId('conversation-1', 'captured-session');

    expect(reports.providerIds).toEqual([
      { conversationId: 'conversation-1', providerSessionId: 'captured-session' },
    ]);
  });

  it('reports session end on stop and on process exit', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime, spawner } = createRuntime({ conversationReports: reports });

    await runtime.startSession(startInput());
    await runtime.stopSession('conversation-1');
    expect(reports.ended).toEqual(['conversation-1']);

    await runtime.startSession(startInput());
    spawner.processes[1]!.emitExit({ exitCode: 0, signal: null });
    await vi.waitFor(() => {
      expect(reports.ended).toEqual(['conversation-1', 'conversation-1']);
    });
  });

  it('reports session end when a running session is deleted', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime } = createRuntime({ conversationReports: reports });

    await runtime.startSession(startInput());
    await runtime.deleteSession('conversation-1');

    expect(reports.ended).toEqual(['conversation-1']);
  });
});

type RuntimeInternals = {
  gitCredentialChannels: { held: Map<string, unknown> };
  sessions: Map<string, unknown>;
  logs: Map<string, unknown>;
  configs: Map<string, unknown>;
  generations: Map<string, unknown>;
  unexpectedRespawns: Map<string, unknown>;
  evictions: Map<string, unknown>;
  stopTeardowns: Map<string, unknown>;
  tmuxLaunches: Map<string, unknown>;
  queuedLaunches: Map<string, unknown>;
  promptSpills: Map<string, unknown>;
  viewSizes: Map<string, unknown>;
  registry: { get(key: string): unknown };
};

describe('TuiAgentsRuntime launches racing an eviction', () => {
  function channel(nonce: string) {
    return {
      mode: 'effective-account' as const,
      channel: { port: 4000, nonce },
      hosts: ['github.com'],
    };
  }

  it('keeps a restart alive when the eviction it queued behind is still in a slow tmux step', async () => {
    const tmuxList = gatedTmuxListSessions();
    const released: string[] = [];
    const { runtime, spawner } = createRuntime({
      exec: { exec: tmuxList.exec },
      releaseGitCredentialChannel: async (nonce) => {
        released.push(nonce);
      },
    });
    const spawnA = holdFirstSpawn(spawner);
    const tmux = { identity: 'proj:task:conversation-1' };

    const startA = runtime.startSession(startInput({ tmux, gitCredentials: channel('cred-A') }));
    await spawnA.entered.promise;
    tmuxList.arm();
    const evictA = runtime.deleteSession('conversation-1');
    const startB = runtime.startSession(startInput({ tmux, gitCredentials: channel('cred-B') }));

    // The eviction looks for the tmux session once the client it is ending has attached.
    spawnA.release.resolve();
    await vi.waitFor(() => expect(spawner.processes).toHaveLength(1));
    spawner.processes[0]!.emitData('attached');
    await tmuxList.entered.promise;
    expect((await startA).success).toBe(false);
    tmuxList.release.resolve();
    await evictA;
    await expect(startB).resolves.toEqual(ok({ outcome: 'started' }));

    const procB = spawner.processes[1]!;
    expect(
      peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1']
    ).toMatchObject({ status: 'running', pid: procB.getPid() });
    expect(spawner.processes[0]!.killCount).toBe(1);
    expect(procB.killCount).toBe(0);
    expect(released).toEqual(['cred-A']);
    await runtime.dispose();
  });

  it('keeps a restart alive when the eviction it queued behind is still removing a prompt spill', async () => {
    const cleanupStarted = deferred<void>();
    const finishCleanup = deferred<void>();
    const cleanups: string[] = [];
    let spills = 0;
    const released: string[] = [];
    const { runtime, spawner } = createRuntime({
      spillPrompt: async (prompt) => {
        const id = `spill-${++spills}`;
        return {
          spilled: true,
          prompt: `${prompt} (${id})`,
          cleanup: async () => {
            cleanups.push(id);
            if (id === 'spill-1') {
              cleanupStarted.resolve();
              await finishCleanup.promise;
            }
          },
        };
      },
      releaseGitCredentialChannel: async (nonce) => {
        released.push(nonce);
      },
    });
    const spawnA = holdFirstSpawn(spawner);

    const startA = runtime.startSession(startInput({ gitCredentials: channel('cred-A') }));
    await spawnA.entered.promise;
    const evictA = runtime.killSession('conversation-1');
    await cleanupStarted.promise;
    const startB = runtime.startSession(startInput({ gitCredentials: channel('cred-B') }));
    spawnA.release.resolve();
    expect((await startA).success).toBe(false);
    finishCleanup.resolve();
    await evictA;
    await expect(startB).resolves.toEqual(ok({ outcome: 'started' }));

    expect(
      peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1']
    ).toMatchObject({ status: 'running' });
    expect(spawner.processes[1]!.killCount).toBe(0);
    expect(cleanups).toEqual(['spill-1']);
    expect(released).toEqual(['cred-A']);
    await runtime.dispose();
    expect(cleanups).toEqual(['spill-1', 'spill-2']);
  });

  it('leaves no record when a spawn rejects after its session was deleted', async () => {
    const { runtime, spawner } = createRuntime();
    const spawnA = holdFirstSpawn(spawner);
    spawner.failWith = new Error('worktree removed');

    const startA = runtime.startSession(startInput());
    await spawnA.entered.promise;
    await runtime.deleteSession('conversation-1');
    spawnA.release.resolve();

    expect(await startA).toMatchObject({ success: false });
    expect(peek(runtime.sessionsLiveModel.get(undefined)!.states.list)).toEqual({});
    expectNoSessionResidue('conversation-1', leakContainers(runtime));
    await runtime.dispose();
  });

  it.each(['buildPromptCommand', 'spawnSpec'] as const)(
    'releases the prompt spill and channel once when %s throws',
    async (failing) => {
      const cleanups: string[] = [];
      const released: string[] = [];
      const { runtime, agentHost } = createRuntime({
        spillPrompt: async (prompt) => ({
          spilled: true,
          prompt,
          cleanup: async () => {
            cleanups.push('spill');
          },
        }),
        releaseGitCredentialChannel: async (nonce) => {
          released.push(nonce);
        },
      });
      if (failing === 'buildPromptCommand') {
        vi.mocked(agentHost.buildPromptCommand).mockRejectedValueOnce(new Error('plugin crashed'));
      } else {
        runtime['spawnSpec'] = () => Promise.reject(new Error('no shell'));
      }

      const result = await runtime.startSession(startInput({ gitCredentials: channel('cred-A') }));

      expect(result).toMatchObject({ success: false, error: { type: 'spawn-failed' } });
      expect(cleanups).toEqual(['spill']);
      expect(released).toEqual(['cred-A']);
      expect(
        peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1']
      ).toMatchObject({ status: 'exited' });
      await runtime.dispose();
      expect(cleanups).toEqual(['spill']);
      expect(released).toEqual(['cred-A']);
    }
  );

  it('does not end a session again when its fallback relaunch is cancelled by a delete', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const intents = createMemorySessionIntentStore();
    const { runtime, spawner, agentHost } = createRuntime({
      conversationReports: reports,
      intents,
    });
    await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    const command = deferred<void>();
    const entered = deferred<void>();
    vi.mocked(agentHost.buildPromptCommand).mockImplementationOnce(async () => {
      entered.resolve();
      await command.promise;
      return ok({ command: 'agent', args: ['run'], env: {} });
    });

    // Exits inside the resume window: the runtime relaunches fresh in the background.
    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
    await entered.promise;
    await runtime.deleteSession('conversation-1');
    const endedAfterDelete = [...reports.ended];
    command.resolve();
    // The relaunch holds the launch mutex until it settles.
    await runtime['launchMutex'].runExclusive('conversation-1', async () => undefined);
    await runtime.dispose();

    expect(endedAfterDelete).toEqual(['conversation-1']);
    expect(reports.ended).toEqual(['conversation-1']);
    const listed = await intents.list();
    expect(listed.success && listed.data).toEqual([]);
    expect(spawner.processes).toHaveLength(1);
  });

  it('ignores output from a replaced process while its fallback relaunch is starting', async () => {
    const clock = createManualClock();
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime, spawner, agentHost } = createRuntime({ clock, conversationReports: reports });
    await runtime.resumeSession(startInput({ sessionId: 'provider-session' }));
    const command = deferred<void>();
    const entered = deferred<void>();
    vi.mocked(agentHost.buildPromptCommand).mockImplementationOnce(async () => {
      entered.resolve();
      await command.promise;
      return ok({ command: 'agent', args: ['run'], env: {} });
    });
    const resumed = spawner.processes[0]!;
    resumed.emitExit({ exitCode: 0, signal: null });
    await entered.promise;
    const before = runtime['lifecycle'].activity('conversation-1').lastOutputAt;
    const activitiesBefore = reports.activities.length;

    // node-pty can deliver data after exit; the relaunch has claimed a newer generation.
    await clock.advanceBy(1_000);
    resumed.emitData('late output from the replaced process');

    expect(runtime['lifecycle'].activity('conversation-1').lastOutputAt).toBe(before);
    expect(reports.activities).toHaveLength(activitiesBefore);
    command.resolve();
    await runtime.dispose();
  });

  it('drops output callbacks from a process whose generation was replaced', async () => {
    const clock = createManualClock();
    const reports = createRecordingConversationLifecycleReporter();
    const { runtime } = createRuntime({ clock, conversationReports: reports });
    const create = vi.spyOn(runtime['registry'], 'create');
    await runtime.startSession(startInput());
    const callbacks = create.mock.calls[0]![2]!;
    await runtime.stopSession('conversation-1');
    const before = runtime['lifecycle'].activity('conversation-1').lastOutputAt;
    const activities = reports.activities.length;

    // The registry drops events of a disposed session; the runtime must not rely on it.
    await clock.advanceBy(1_000);
    callbacks.onData?.('late output');

    expect(runtime['lifecycle'].activity('conversation-1').lastOutputAt).toBe(before);
    expect(reports.activities).toHaveLength(activities);
    await runtime.dispose();
  });

  it("lets a restart proceed when the previous stop's tmux kill never completes", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let hang = false;
    const { runtime, spawner } = createRuntime({
      exec: {
        exec: vi.fn((_cmd: string, args?: string[]) =>
          hang && args?.includes('list-sessions')
            ? new Promise<never>(() => undefined)
            : Promise.resolve({ stdout: '', stderr: '' })
        ),
      },
    });
    const warn = vi.spyOn(runtime['deps'].logger, 'warn');
    try {
      const tmux = { identity: 'proj:task:conversation-1' };
      await runtime.startSession(startInput({ tmux }));
      spawner.processes[0]!.emitData('attached');
      hang = true;
      await runtime.stopSession('conversation-1');
      hang = false;
      let restarted = false;
      const restart = runtime.startSession(startInput({ tmux })).then((result) => {
        restarted = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(TMUX_COMMAND_TIMEOUT_MS - 1);
      expect(restarted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(restart).resolves.toEqual(ok({ outcome: 'started' }));
      expect(spawner.processes).toHaveLength(2);
      expect(
        warn.mock.calls.filter(([message]) => String(message).includes('tmux did not respond'))
      ).toHaveLength(1);
    } finally {
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('never gives a restarted key a generation an earlier launch held', async () => {
    const { runtime } = createRuntime();
    await runtime.startSession(startInput());
    const first = runtime['generations'].get('conversation-1');
    await runtime.deleteSession('conversation-1');
    await runtime.startSession(startInput());

    expect(runtime['generations'].get('conversation-1')).not.toBe(first);
    await runtime.dispose();
  });

  it('bounds hung prompt-file removal during deleteSession and still releases the credential channel', async () => {
    vi.useFakeTimers();
    const releaseChannel = vi.fn(async () => undefined);
    const { runtime } = createRuntime({
      spillPrompt: async (prompt) => ({
        prompt,
        spilled: true,
        cleanup: () => new Promise<void>(() => undefined),
      }),
      releaseGitCredentialChannel: releaseChannel,
    });
    const warn = vi.spyOn(runtime['deps'].logger, 'warn');
    try {
      await runtime.startSession(
        startInput({
          initialPrompt: 'hello',
          gitCredentials: {
            mode: 'effective-account',
            channel: { port: 12345, nonce: 'chan-1' },
            hosts: ['github.com'],
          },
        })
      );

      let deleted = false;
      const deleting = runtime.deleteSession('conversation-1').then((res) => {
        deleted = true;
        return res;
      });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(deleted).toBe(false);
      expect(releaseChannel).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await expect(deleting).resolves.toEqual(ok(undefined));
      expect(releaseChannel).toHaveBeenCalledWith('chan-1');
      expect(
        warn.mock.calls.filter(([message]) =>
          String(message).includes('Timed out removing TUI prompt file')
        )
      ).toHaveLength(1);
    } finally {
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it('tracks bounded prompt-file cleanup in stopSession teardown so a restart waits for it', async () => {
    vi.useFakeTimers();
    const { runtime, spawner } = createRuntime({
      spillPrompt: async (prompt) => ({
        prompt,
        spilled: true,
        cleanup: () => new Promise<void>(() => undefined),
      }),
    });
    try {
      await runtime.startSession(startInput({ initialPrompt: 'hello' }));

      let stopped = false;
      const stopping = runtime.stopSession('conversation-1').then((res) => {
        stopped = true;
        return res;
      });
      let restarted = false;
      const restarting = runtime
        .startSession(startInput({ initialPrompt: undefined }))
        .then((res) => {
          restarted = true;
          return res;
        });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(stopped).toBe(false);
      expect(restarted).toBe(false);
      expect(spawner.processes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      await expect(stopping).resolves.toEqual(ok(undefined));
      await expect(restarting).resolves.toEqual(ok({ outcome: 'started' }));
      expect(spawner.processes).toHaveLength(2);
    } finally {
      await runtime.dispose();
      vi.useRealTimers();
    }
  });
});

/** Reflects over the runtime's per-key maps so the shared leak check can see them. */
function leakContainers(runtime: TuiAgentsRuntime): LeakCheckContainer[] {
  const internals = runtime as unknown as RuntimeInternals;
  return [
    mapContainer('gitCredentialChannels', internals.gitCredentialChannels.held),
    mapContainer('sessions', internals.sessions),
    mapContainer('logs', internals.logs),
    mapContainer('configs', internals.configs),
    mapContainer('generations', internals.generations),
    mapContainer('unexpectedRespawns', internals.unexpectedRespawns),
    mapContainer('evictions', internals.evictions),
    mapContainer('stopTeardowns', internals.stopTeardowns),
    mapContainer('tmuxLaunches', internals.tmuxLaunches),
    mapContainer('queuedLaunches', internals.queuedLaunches),
    mapContainer('promptSpills', internals.promptSpills),
    mapContainer('viewSizes', internals.viewSizes),
    { name: 'ptyRegistry', has: (key) => internals.registry.get(key) !== undefined },
    {
      name: 'sessionsList',
      has: (key) => key in peek(runtime.sessionsLiveModel.get(undefined)!.states.list),
    },
    {
      name: 'agentStatesList',
      has: (key) => key in peek(runtime.agentStatesLiveModel.get(undefined)!.states.list),
    },
  ];
}
