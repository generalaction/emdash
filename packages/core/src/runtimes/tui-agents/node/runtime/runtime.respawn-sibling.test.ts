/**
 * Examples (not a property): a crashed agent outside tmux is respawned once, by resume when a
 * session id is known. A provider whose resume cannot name that id reopens the latest session in
 * the folder, which is another conversation's once one launched there, so that respawn starts a
 * new session instead.
 */
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { createManualClock } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TuiAgentStartInput } from '#runtimes/tui-agents/api';
import type {
  AgentPluginHost,
  CommandContext,
  ResolvedTuiProvider,
} from '#services/agent-plugins/api/plugins';
import { createRecordingConversationLifecycleReporter } from '#services/conversation-reports/node/testing';
import type { IExecutionContext } from '#services/exec/api';
import { FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { TuiAgentsRuntime } from './runtime';

const MINE = 'mine';
const SIBLING = 'sibling';

/** As OpenCode, MiMo Code and Kilo Code: a native `ses…` id is named, anything else is not. */
function continuesLatest(ctx: Pick<CommandContext, 'isResuming' | 'providerSessionId'>): string[] {
  if (!ctx.isResuming) return [];
  return ctx.providerSessionId?.startsWith('ses')
    ? ['--session', ctx.providerSessionId]
    : ['--continue'];
}

/** As Claude Code: every resume names the id it is given. */
function namesEverySession(
  ctx: Pick<CommandContext, 'isResuming' | 'providerSessionId'>
): string[] {
  return ctx.isResuming ? ['--resume', ctx.providerSessionId ?? ''] : [];
}

function createRuntime(buildArgs: typeof continuesLatest = continuesLatest) {
  const clock = createManualClock();
  const spawner = new FakePtySpawner();
  const reports = createRecordingConversationLifecycleReporter();
  const launches: string[][] = [];
  const provider: ResolvedTuiProvider = {
    name: 'Test Agent',
    prompt: { kind: 'argv' },
    hooks: { kind: 'none' },
    buildCommand: (ctx) => ({ command: ctx.cli, args: buildArgs(ctx), env: {} }),
  };
  const agentHost = {
    homeDir: '/home/test',
    resolveTuiProvider: () => provider,
    get: () => ({ capabilities: { hooks: { kind: 'none' } }, behavior: {} }),
    buildPromptCommand: async (_id: string, ctx: Omit<CommandContext, 'cli'>) => {
      const args = buildArgs(ctx);
      launches.push(args);
      return ok({ command: 'agent', args, env: {} });
    },
  } as unknown as AgentPluginHost;
  const runtime = new TuiAgentsRuntime({
    agentHost,
    env: async () => ({ PATH: '/bin', SHELL: '/bin/sh' }),
    exec: {
      exec: async () => ({ stdout: '', stderr: '' }),
      execStreaming: async () => ({ exitCode: 0 }),
      dispose: () => undefined,
    } as unknown as IExecutionContext,
    intents: createMemorySessionIntentStore(),
    conversationReports: reports,
    spawner,
    clock,
    platform: 'linux',
    logger: noopLogger,
  });

  /** Crashes the first conversation's process after the early-exit window; awaits the respawn. */
  async function crash(): Promise<void> {
    await clock.advanceBy(4_000);
    spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
    await vi.advanceTimersByTimeAsync(500);
  }

  const resumeState = (conversationId: string) =>
    peek(runtime.sessionsLiveModel.get(undefined)!.states.list)[conversationId]?.resume;

  return { runtime, spawner, reports, launches, crash, resumeState };
}

function input(
  conversationId: string,
  overrides: Partial<TuiAgentStartInput> = {}
): TuiAgentStartInput {
  return {
    conversationId,
    providerId: 'agent',
    cwd: '/workspace',
    sessionId: null,
    model: null,
    cols: 80,
    rows: 24,
    ...overrides,
  };
}

/** The conversation's own id stands in for a native session id that was never captured. */
const unnamed = (overrides: Partial<TuiAgentStartInput> = {}) =>
  input(MINE, { sessionId: MINE, ...overrides });

describe('respawn of a crashed agent beside another conversation', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts a new session when its resume would reopen the latest one in the folder', async () => {
    const { runtime, launches, reports, crash, resumeState } = createRuntime();
    try {
      // Alone when it was resumed; the sibling launched afterwards.
      await runtime.resumeSession(unnamed());
      await runtime.startSession(input(SIBLING));
      await crash();

      expect(launches).toEqual([['--continue'], [], []]);
      expect(resumeState(MINE)).toEqual({
        requested: true,
        outcome: 'fresh-fallback',
        reason: 'sibling-session-in-folder',
      });
      expect(resumeState(SIBLING)).toBeNull();
      expect(
        reports.started.map(({ conversationId, providerSessionId, resumeOutcome }) => ({
          conversationId,
          providerSessionId,
          resumeOutcome,
        }))
      ).toEqual([
        { conversationId: MINE, providerSessionId: MINE, resumeOutcome: 'loaded' },
        { conversationId: SIBLING, providerSessionId: null, resumeOutcome: null },
        { conversationId: MINE, providerSessionId: null, resumeOutcome: 'replaced-by-new' },
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it('still resumes the latest session when no other conversation launched there', async () => {
    const { runtime, launches, crash, resumeState } = createRuntime();
    try {
      await runtime.resumeSession(unnamed());
      await runtime.startSession(input('other-folder', { cwd: '/elsewhere' }));
      await runtime.startSession(input('other-provider', { providerId: 'other-agent' }));
      await crash();

      expect(launches).toEqual([['--continue'], [], [], ['--continue']]);
      expect(resumeState(MINE)).toEqual({ requested: true, outcome: 'resumed' });
    } finally {
      await runtime.dispose();
    }
  });

  it('still resumes a session its command names', async () => {
    const { runtime, launches, crash } = createRuntime();
    try {
      await runtime.resumeSession(input(MINE, { sessionId: 'ses_mine' }));
      await runtime.startSession(input(SIBLING));
      await crash();

      expect(launches).toEqual([['--session', 'ses_mine'], [], ['--session', 'ses_mine']]);
    } finally {
      await runtime.dispose();
    }
  });

  it('still resumes by the conversation id when the provider names it', async () => {
    const { runtime, launches, crash } = createRuntime(namesEverySession);
    try {
      await runtime.resumeSession(unnamed());
      await runtime.startSession(input(SIBLING));
      await crash();

      expect(launches).toEqual([['--resume', MINE], [], ['--resume', MINE]]);
    } finally {
      await runtime.dispose();
    }
  });

  it('respawns a fresh start without a session id as a fresh start', async () => {
    const { runtime, launches, crash, resumeState } = createRuntime();
    try {
      await runtime.startSession(input(MINE));
      await runtime.startSession(input(SIBLING));
      await crash();

      expect(launches).toEqual([[], [], []]);
      expect(resumeState(MINE)).toBeNull();
    } finally {
      await runtime.dispose();
    }
  });

  it.each([
    ['stopped', (runtime: TuiAgentsRuntime) => runtime.stopSession(SIBLING)],
    ['evicted as idle', (runtime: TuiAgentsRuntime) => runtime.deactivateSession(SIBLING, 'idle')],
  ])('counts a sibling that was %s: its session stays in the folder', async (_name, end) => {
    const { runtime, launches, crash } = createRuntime();
    try {
      await runtime.resumeSession(unnamed());
      await runtime.startSession(input(SIBLING));
      await end(runtime);
      await crash();

      expect(launches).toEqual([['--continue'], [], []]);
    } finally {
      await runtime.dispose();
    }
  });

  it('counts a sibling that was deleted: the agent keeps its session', async () => {
    const { runtime, launches, crash } = createRuntime();
    try {
      await runtime.resumeSession(unnamed());
      await runtime.startSession(input(SIBLING));
      await runtime.deleteSession(SIBLING);
      await crash();

      expect(launches).toEqual([['--continue'], [], []]);
    } finally {
      await runtime.dispose();
    }
  });

  it('does not count a sibling whose agent never started', async () => {
    const { runtime, spawner, launches, crash } = createRuntime();
    try {
      await runtime.resumeSession(unnamed());
      spawner.failWith = new Error('spawn failed');
      const started = await runtime.startSession(input(SIBLING));
      spawner.failWith = null;
      await crash();

      expect(started.success).toBe(false);
      expect(launches).toEqual([['--continue'], [], ['--continue']]);
    } finally {
      await runtime.dispose();
    }
  });

  it('counts a sibling in another folder when the latest session is host-wide', async () => {
    const { runtime, launches, crash } = createRuntime();
    try {
      await runtime.resumeSession(unnamed({ providerId: 'continue' }));
      await runtime.startSession(input(SIBLING, { providerId: 'continue', cwd: '/elsewhere' }));
      await crash();

      expect(launches).toEqual([['--continue'], [], []]);
    } finally {
      await runtime.dispose();
    }
  });
});
