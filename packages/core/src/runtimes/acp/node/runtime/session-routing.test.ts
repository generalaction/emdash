/**
 * #3602 (invariants report 2, CE-R1): an update for one conversation's session never re-homes
 * another conversation of the same agent process onto that session.
 *
 * Two chats of one provider in one task share one agent process. Claude's adapter sends
 * `available_commands_update` on a new session right after answering `session/new`, so the
 * update can be processed before the response. Before the fix the router handed any unknown
 * session id to the conversation being loaded on that process, which then adopted it.
 */
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { createRecordingConversationLifecycleReporter } from '#services/conversation-reports/node/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { AcpRuntime } from './runtime';
import { routeOwnerId } from './session-router';

/** Lets every pending promise and I/O callback run; counted turns, no wall-clock wait. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 25; turn++) await new Promise<void>((r) => setImmediate(r));
}

function commandsUpdate(sessionId: string): SessionUpdate {
  return {
    sessionUpdate: 'available_commands_update',
    availableCommands: [{ name: `from-${sessionId}`, description: sessionId }],
  } as SessionUpdate;
}

describe('#3602: updates never re-home a conversation onto another conversation’s session', () => {
  it('an update on A’s brand-new session during B’s load stays with A (CE-R1)', async () => {
    const reports = createRecordingConversationLifecycleReporter();
    const h = makeAcpHarness({
      lifecycle: { connectionIdleTtlMs: 60_000 },
      conversationReports: reports,
    });
    const rt = new AcpRuntime(h.deps);

    // Conversation B has a saved provider session and is being restored (session/load).
    const load = deferred<Record<string, never>>();
    h.agent.loadSession.mockImplementationOnce(async () => load.promise);
    const startB = rt.startSession(
      makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' }),
      'resume'
    );
    await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledOnce());

    // Meanwhile the user opens a new chat A in the same task. The agent announces A's
    // commands on the new session before its session/new response is processed.
    h.agent.newSession.mockImplementationOnce(async () => {
      await h
        .client()
        .sessionUpdate({ sessionId: 'session-a', update: commandsUpdate('session-a') });
      return { sessionId: 'session-a' };
    });
    const startA = rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh');
    await settle();
    load.resolve({});
    expect(await startA).toEqual(ok({ sessionId: 'session-a' }));
    const b = await startB;

    // B must still be bound to its own provider session ...
    expect.soft(b).toEqual(ok({ sessionId: 'session-b' }));
    // ... the saved intent (what the next app start restores) still names session-b ...
    const intents = await h.deps.intents.list();
    expect
      .soft(intents.success && intents.data.find((i) => i.conversationId === 'conv-b')?.sessionId)
      .toBe('session-b');
    // ... the conversation index (SQLite) is told B runs session-b ...
    await vi.waitFor(() =>
      expect(reports.started.some((r) => r.conversationId === 'conv-b')).toBe(true)
    );
    expect
      .soft(reports.started.find((r) => r.conversationId === 'conv-b')?.providerSessionId)
      .toBe('session-b');
    expect.soft(reports.providerIds).toEqual([]);
    // ... B's next prompt goes to session-b, never to A's session ...
    h.agent.prompt.mockClear();
    await rt.sendPrompt('conv-b', { text: 'for B' });
    expect
      .soft(h.agent.prompt.mock.calls.map(([request]) => request.sessionId))
      .toEqual(['session-b']);
    // ... and A, not B, received A's first command list.
    expect.soft(commandNames(rt, 'conv-a')).toEqual(['from-session-a']);
    expect.soft(commandNames(rt, 'conv-b')).toEqual([]);
    await rt.dispose();
  });

  it('drops late traffic of an aborted session/new; another chat’s load keeps its id', async () => {
    const h = makeAcpHarness({
      lifecycle: { connectionIdleTtlMs: 60_000, activationDrainTimeoutMs: 20 },
    });
    const rt = new AcpRuntime(h.deps);
    const created = deferred<{ sessionId: string }>();
    h.agent.newSession.mockImplementationOnce(async () => created.promise);
    const startA = rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh');
    await vi.waitFor(() => expect(h.agent.newSession).toHaveBeenCalledOnce());
    const stopping = rt.terminateSession('conv-a');
    expect((await startA).success).toBe(false);

    // The agent answers the abandoned request late and announces its commands; meanwhile B loads.
    const load = deferred<Record<string, never>>();
    h.agent.loadSession.mockImplementationOnce(async () => load.promise);
    const startB = rt.startSession(
      makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' }),
      'resume'
    );
    created.resolve({ sessionId: 'session-orphan' });
    await settle();
    expect(h.agent.loadSession).toHaveBeenCalledOnce();
    await h.client().sessionUpdate({
      sessionId: 'session-orphan',
      update: commandsUpdate('session-orphan'),
    });
    load.resolve({});
    // Not adopted by the loading chat.
    expect(await startB).toEqual(ok({ sessionId: 'session-b' }));
    expect(commandNames(rt, 'conv-b')).toEqual([]);
    await stopping;
    await rt.dispose();
  });

  it('drops an unknown-id update during a load; the loading chat keeps its own id', async () => {
    const intents = createMemorySessionIntentStore();
    const h = makeAcpHarness({ lifecycle: { connectionIdleTtlMs: 60_000 }, intents });
    const rt = new AcpRuntime(h.deps);
    h.agent.loadSession.mockImplementationOnce(async () => {
      await h
        .client()
        .sessionUpdate({ sessionId: 'session-b', update: commandsUpdate('session-b') });
      await h.client().sessionUpdate({ sessionId: 'stray', update: commandsUpdate('stray') });
      return {};
    });
    expect(
      await rt.startSession(
        makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' }),
        'resume'
      )
    ).toEqual(ok({ sessionId: 'session-b' }));
    expect(commandNames(rt, 'conv-b')).toEqual(['from-session-b']);
    expect(intents.snapshot().find((i) => i.conversationId === 'conv-b')?.sessionId).toBe(
      'session-b'
    );
    await rt.dispose();
  });

  it('delivers the early updates of two concurrent new sessions to their own chats', async () => {
    const h = makeAcpHarness({ lifecycle: { connectionIdleTtlMs: 60_000 } });
    const rt = new AcpRuntime(h.deps);
    const answers = [deferred<{ sessionId: string }>(), deferred<{ sessionId: string }>()];
    h.agent.newSession
      .mockImplementationOnce(() => answers[0]!.promise)
      .mockImplementationOnce(() => answers[1]!.promise);
    const startA = rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh');
    const startC = rt.startSession(makeStartInput({ conversationId: 'conv-c' }), 'fresh');
    // No ordering between the two: both requests are out before either is answered.
    await vi.waitFor(() => expect(h.agent.newSession).toHaveBeenCalledTimes(2));
    await h.client().sessionUpdate({ sessionId: 'new-2', update: commandsUpdate('new-2') });
    await h.client().sessionUpdate({ sessionId: 'new-1', update: commandsUpdate('new-1') });
    await h.client().sessionUpdate({ sessionId: 'stray', update: commandsUpdate('stray') });
    answers[1]!.resolve({ sessionId: 'new-2' });
    answers[0]!.resolve({ sessionId: 'new-1' });
    expect(await startA).toEqual(ok({ sessionId: 'new-1' }));
    expect(await startC).toEqual(ok({ sessionId: 'new-2' }));
    expect(commandNames(rt, 'conv-a')).toEqual(['from-new-1']);
    expect(commandNames(rt, 'conv-c')).toEqual(['from-new-2']);
    await rt.dispose();
  });

  it('a failed session/new leaves nothing held: a later new chat still gets its first updates', async () => {
    // If a failed request stayed pending, unknown updates would be held from then on and fill
    // the bounded hold, and a later new chat would lose its first command list.
    const h = makeAcpHarness({ lifecycle: { connectionIdleTtlMs: 60_000 } });
    const rt = new AcpRuntime(h.deps);
    expect(await rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh')).toEqual(
      ok({ sessionId: 'session-1' })
    );
    h.agent.newSession.mockRejectedValueOnce(new Error('agent refused'));
    expect(
      (await rt.startSession(makeStartInput({ conversationId: 'conv-x' }), 'fresh')).success
    ).toBe(false);
    for (let i = 0; i < 300; i++) {
      await h.client().sessionUpdate({ sessionId: `stray-${i}`, update: commandsUpdate('stray') });
    }
    h.agent.newSession.mockImplementationOnce(async () => {
      await h
        .client()
        .sessionUpdate({ sessionId: 'session-c', update: commandsUpdate('session-c') });
      return { sessionId: 'session-c' };
    });
    expect(await rt.startSession(makeStartInput({ conversationId: 'conv-c' }), 'fresh')).toEqual(
      ok({ sessionId: 'session-c' })
    );
    expect(commandNames(rt, 'conv-c')).toEqual(['from-session-c']);
    await rt.dispose();
  });

  it('a hung load delays no new chat; another load waits for it, as on main', async () => {
    const h = makeAcpHarness({
      lifecycle: { connectionIdleTtlMs: 60_000, activationDrainTimeoutMs: 20 },
    });
    const rt = new AcpRuntime(h.deps);
    h.agent.loadSession.mockImplementationOnce(() => new Promise(() => {}));
    const startB = rt.startSession(
      makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' }),
      'resume'
    );
    await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledOnce());
    // A new chat starts at once.
    expect(await rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh')).toEqual(
      ok({ sessionId: 'session-1' })
    );
    // Loads on one agent process are serialized, as on main: C's load waits until B's restore
    // is given up (here: B is deleted), then runs.
    const startC = rt.startSession(
      makeStartInput({ conversationId: 'conv-c', sessionId: 'session-c' }),
      'resume'
    );
    await settle();
    expect(h.agent.loadSession).toHaveBeenCalledOnce();
    await rt.terminateSession('conv-b');
    expect((await startB).success).toBe(false);
    expect(await startC).toEqual(ok({ sessionId: 'session-c' }));
    await rt.dispose();
  });

  it('leaves a working chat untouched whatever a sibling’s load on its process does', async () => {
    const h = makeAcpHarness({
      lifecycle: { connectionIdleTtlMs: 60_000, activationDrainTimeoutMs: 20 },
    });
    const rt = new AcpRuntime(h.deps);
    expect(await rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh')).toEqual(
      ok({ sessionId: 'session-1' })
    );
    // A works: a turn running, a permission prompt open, a message queued.
    const turn = deferred<{ stopReason: 'end_turn' }>();
    h.agent.prompt.mockImplementationOnce(() => turn.promise);
    await rt.sendPrompt('conv-a', { text: 'work' });
    const permission = h.client().requestPermission({
      sessionId: 'session-1',
      toolCall: { toolCallId: 'tool-1' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await settle();
    expect(rt.getSessionState('conv-a').pendingPermissions).toHaveLength(1);
    await rt.sendPrompt('conv-a', { text: 'queued' });

    // Sibling B restores on the same process: replays, sends a stray id, hangs, is deleted.
    h.agent.loadSession.mockImplementationOnce(async () => {
      await h.client().sessionUpdate({ sessionId: 'session-b', update: commandsUpdate('b') });
      await h.client().sessionUpdate({ sessionId: 'stray', update: commandsUpdate('stray') });
      return new Promise(() => {});
    });
    const startB = rt.startSession(
      makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' }),
      'resume'
    );
    await settle();
    await rt.terminateSession('conv-b');
    expect((await startB).success).toBe(false);

    const state = rt.getSessionState('conv-a');
    expect(state.pendingPermissions).toHaveLength(1);
    expect(state.queuedPrompts).toHaveLength(1);
    expect(rt.resolvePermission('conv-a', state.pendingPermissions[0]!.requestId, 'allow')).toEqual(
      ok()
    );
    await expect(permission).resolves.toMatchObject({ outcome: { outcome: 'selected' } });
    turn.resolve({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(h.agent.prompt).toHaveBeenCalledTimes(2));
    expect(h.agent.prompt.mock.calls.map(([request]) => request.sessionId)).toEqual([
      'session-1',
      'session-1',
    ]);
    expect(commandNames(rt, 'conv-a')).toEqual([]);
    await rt.dispose();
  });

  it('never re-points a chat even if an update on another id were routed to it', async () => {
    // Defence in depth: the router routes no foreign id to a conversation; if it ever did, the
    // update is dropped and the chat keeps the session its own new or load gave it.
    const reports = createRecordingConversationLifecycleReporter();
    const intents = createMemorySessionIntentStore();
    const h = makeAcpHarness({
      lifecycle: { connectionIdleTtlMs: 60_000 },
      conversationReports: reports,
      intents,
    });
    const rt = new AcpRuntime(h.deps);
    const input = makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' });
    expect(await rt.startSession(input, 'resume')).toEqual(ok({ sessionId: 'session-b' }));
    const connection = rt.connections.peek({ providerId: input.providerId, cwd: input.cwd })!;
    rt.manager.router.register(
      routeOwnerId(connection.key, connection.generation),
      'session-a',
      'conv-b'
    );
    await h.client().sessionUpdate({ sessionId: 'session-a', update: commandsUpdate('session-a') });
    await settle();

    expect(commandNames(rt, 'conv-b')).toEqual([]);
    expect(reports.providerIds).toEqual([]);
    expect(intents.snapshot().find((i) => i.conversationId === 'conv-b')?.sessionId).toBe(
      'session-b'
    );
    h.agent.prompt.mockClear();
    await rt.sendPrompt('conv-b', { text: 'for B' });
    expect(h.agent.prompt.mock.calls.map(([request]) => request.sessionId)).toEqual(['session-b']);
    await rt.dispose();
  });

  it.each([
    ['announced before its traffic', 'before'],
    ['announced after its traffic', 'after'],
    ['never announced (its traffic is dropped)', 'never'],
  ])('does not fail a load whose subagent is %s during the replay', async (_name, when) => {
    const h = makeAcpHarness({ lifecycle: { connectionIdleTtlMs: 60_000 } });
    const rt = new AcpRuntime(h.deps);
    const announce = () =>
      h.client().sessionUpdate({
        sessionId: 'session-b',
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child-1',
          state: { state: 'idle' },
        } as unknown as SessionUpdate,
      });
    const childTraffic = () =>
      h.client().sessionUpdate({
        sessionId: 'child-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'child' },
        } as SessionUpdate,
      });
    h.agent.loadSession.mockImplementationOnce(async () => {
      if (when === 'before') await announce();
      await childTraffic();
      if (when === 'after') await announce();
      if (when === 'never') {
        // The parent's own replay (Grok may replay child sessions without announcing them).
        await h.client().sessionUpdate({
          sessionId: 'session-b',
          update: commandsUpdate('session-b'),
        });
      }
      return {};
    });
    expect(
      await rt.startSession(
        makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' }),
        'resume'
      )
    ).toEqual(ok({ sessionId: 'session-b' }));
    await rt.dispose();
  });

  describe('orderings of new, load, their updates and their responses on one process', () => {
    // Every ordering for a new chat and a loading chat, with a stray update at every point. The
    // three-chat scenarios have 504 and 3 360 orderings, each needing its own runtime: a
    // fixed-seed sample runs (ACP_ROUTING_ORDERINGS=all runs every one), and the explicit test
    // above pins both early updates before either answer, answered in reverse.
    const scenarios: { name: string; chats: Chat[]; stray?: boolean; sample?: number }[] = [
      {
        name: 'a new chat and a loading chat',
        chats: [
          { id: 'conv-a', kind: 'new' },
          { id: 'conv-b', kind: 'load' },
        ],
        stray: true,
      },
      {
        name: 'a new chat and two loading chats',
        chats: [
          { id: 'conv-a', kind: 'new' },
          { id: 'conv-b', kind: 'load' },
          { id: 'conv-c', kind: 'load' },
        ],
        sample: SAMPLE,
      },
      {
        name: 'two new chats and a loading chat',
        chats: [
          { id: 'conv-a', kind: 'new' },
          { id: 'conv-b', kind: 'load' },
          { id: 'conv-c', kind: 'new' },
        ],
        sample: SAMPLE,
      },
    ];
    for (const { name, chats, stray = false, sample } of scenarios) {
      it(`routes each update to its owner or drops it: ${name}`, async () => {
        const all = orderings(chats, stray);
        const chosen = sample && !EXHAUSTIVE ? sampled(all, sample) : all;
        const failures: string[] = [];
        for (const script of chosen) {
          const run = await runScript(chats, script, stray);
          try {
            const failure = run.failure ?? (await run.finish());
            if (failure) failures.push(`${script.join(' → ')}: ${failure}`);
          } finally {
            await run.dispose();
          }
          if (failures.length >= 3) break;
        }
        expect(failures).toEqual([]);
        expect(chosen.length).toBe(
          sample && !EXHAUSTIVE ? Math.min(sample, all.length) : all.length
        );
      }, 60_000);
    }
  });
});

type Chat = { id: string; kind: 'new' | 'load' };

const EXHAUSTIVE = process.env.ACP_ROUTING_ORDERINGS === 'all';
/** Orderings run per three-chat scenario (out of 504 and 3 360). */
const SAMPLE = 300;

/**
 * Every complete ordering, from a model of the runtime: a new chat's `session/new` is sent when
 * it starts; loads on one process are sent one after another, each when the previous one is
 * answered; a load replays before it is answered. Chats of the same kind are interchangeable,
 * so they start in list order.
 */
function orderings(chats: Chat[], withStray: boolean): string[][] {
  const out: string[][] = [];
  const walk = (script: string[]) => {
    const has = (action: string) => script.includes(action);
    const started = chats.filter((c) => has(`start:${c.id}`));
    const news = started.filter((c) => c.kind === 'new');
    const next: string[] = [];
    for (const chat of chats) {
      const before = chats.slice(0, chats.indexOf(chat)).filter((c) => c.kind === chat.kind);
      if (!has(`start:${chat.id}`) && before.every((c) => has(`start:${c.id}`))) {
        next.push(`start:${chat.id}`);
      }
    }
    news.forEach((_, i) => {
      if (!has(`early:${i + 1}`)) next.push(`early:${i + 1}`);
      if (!has(`respond:${i + 1}`)) next.push(`respond:${i + 1}`);
    });
    const loadOrder = script
      .filter((a) => a.startsWith('start:'))
      .map((a) => a.slice('start:'.length))
      .filter((id) => chats.find((c) => c.id === id)!.kind === 'load');
    for (const id of loadOrder) {
      if (!has(`replay:${id}`)) next.push(`replay:${id}`);
      else if (!has(`loaded:${id}`)) next.push(`loaded:${id}`);
      if (!has(`loaded:${id}`)) break;
    }
    if (withStray && started.length > 0 && !has('stray')) next.push('stray');
    if (next.length === 0) out.push(script);
    for (const action of next) walk([...script, action]);
  };
  walk([]);
  return out;
}

/** `count` orderings picked with a fixed seed (mulberry32), so every run checks the same ones. */
function sampled(all: string[][], count: number): string[][] {
  let a = 3602;
  const random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pool = [...all];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, count);
}

function commandNames(rt: AcpRuntime, conversationId: string): string[] {
  const config = peek(rt.sessionLiveModels(conversationId)!.states.config);
  return (config?.availableCommands ?? []).map((command) => command.name);
}

/**
 * Plays `script` against a fresh runtime, the test acting as the agent: `start:<conv>` starts a
 * conversation; `early:<n>` sends an update on the n-th new session (any time after its
 * `session/new` arrived, before or after its response); `respond:<n>` answers it;
 * `replay:<conv>` sends a load's replayed update; `loaded:<conv>` answers the load; `stray`
 * sends an update on a session nobody owns. After every action it checks that no stored
 * session id (start result, intent, conversation index report) names another chat's session,
 * then reports which actions are enabled next.
 */
async function runScript(chats: Chat[], script: string[], withStray: boolean) {
  const reports = createRecordingConversationLifecycleReporter();
  const h = makeAcpHarness({
    lifecycle: { connectionIdleTtlMs: 60_000 },
    conversationReports: reports,
  });
  const rt = new AcpRuntime(h.deps);
  const news: { answer: ReturnType<typeof deferred<{ sessionId: string }>>; early: boolean }[] = [];
  const loads = new Map<
    string,
    { answer: ReturnType<typeof deferred<Record<string, never>>>; replayed: boolean }
  >();
  h.agent.newSession.mockImplementation(async () => {
    const answer = deferred<{ sessionId: string }>();
    news.push({ answer, early: false });
    return answer.promise;
  });
  h.agent.loadSession.mockImplementation(async ({ sessionId }: { sessionId: string }) => {
    const answer = deferred<Record<string, never>>();
    loads.set(sessionId, { answer, replayed: false });
    return answer.promise;
  });
  const savedSession = (chat: Chat) => `saved-${chat.id}`;
  const starts = new Map<string, Promise<unknown>>();
  const results = new Map<string, unknown>();
  let stray = false;
  const responded = new Set<number>();

  /** Session ids only a new chat may hold: the ones the agent minted. */
  const minted = () => news.map((_, index) => `new-${index + 1}`);
  const check = async (): Promise<string | null> => {
    const held = new Map<string, Set<string>>();
    const note = (conversationId: string, sessionId: string | null | undefined) => {
      if (!sessionId) return;
      if (!held.has(conversationId)) held.set(conversationId, new Set());
      held.get(conversationId)!.add(sessionId);
    };
    for (const [conversationId, result] of results) {
      const value = result as { success: boolean; data?: { sessionId: string } };
      if (value.success) note(conversationId, value.data?.sessionId);
    }
    const intents = await h.deps.intents.list();
    if (intents.success) for (const i of intents.data) note(i.conversationId, i.sessionId);
    for (const r of reports.started) note(r.conversationId, r.providerSessionId);
    for (const r of reports.providerIds) note(r.conversationId, r.providerSessionId);
    const owners = new Map<string, string>();
    for (const chat of chats) {
      const ids = [...(held.get(chat.id) ?? [])];
      if (ids.length > 1) return `${chat.id} held ${ids.join(' and ')}`;
      const [id] = ids;
      if (!id) continue;
      const own = chat.kind === 'load' ? id === savedSession(chat) : minted().includes(id);
      if (!own) return `${chat.id} holds ${id}, which is not its own session`;
      if (owners.has(id)) return `${chat.id} and ${owners.get(id)} both hold ${id}`;
      owners.set(id, chat.id);
    }
    return null;
  };

  /** What the agent or the user can do next, given the requests the runtime has sent. */
  const enabledAfter = (done: string[]): string[] => {
    const enabled: string[] = [];
    for (const chat of chats) if (!starts.has(chat.id)) enabled.push(`start:${chat.id}`);
    news.forEach((call, i) => {
      if (!call.early) enabled.push(`early:${i + 1}`);
      if (!responded.has(i + 1)) enabled.push(`respond:${i + 1}`);
    });
    for (const chat of chats) {
      const load = loads.get(savedSession(chat));
      if (!load) continue;
      if (!load.replayed) enabled.push(`replay:${chat.id}`);
      else if (!done.includes(`loaded:${chat.id}`)) enabled.push(`loaded:${chat.id}`);
    }
    if (withStray && !stray && starts.size > 0) enabled.push('stray');
    return enabled;
  };

  let failure: string | null = null;
  for (const [step, action] of script.entries()) {
    // The ordering was generated from a model of when the runtime sends its requests; the
    // runtime must agree, or the ordering is not one that can happen.
    if (!enabledAfter(script.slice(0, step)).includes(action)) {
      failure = `ordering not possible: ${action} at step ${step}`;
      break;
    }
    const [verb, arg = ''] = action.split(':');
    if (verb === 'start') {
      const chat = chats.find((c) => c.id === arg)!;
      const input =
        chat.kind === 'load'
          ? makeStartInput({ conversationId: chat.id, sessionId: savedSession(chat) })
          : makeStartInput({ conversationId: chat.id });
      const start = rt.startSession(input, chat.kind === 'load' ? 'resume' : 'fresh');
      starts.set(chat.id, start);
      void start.then(
        (result) => results.set(chat.id, result),
        () => {}
      );
    } else if (verb === 'early') {
      const index = Number(arg);
      news[index - 1]!.early = true;
      void h
        .client()
        .sessionUpdate({ sessionId: `new-${index}`, update: commandsUpdate(`new-${index}`) });
    } else if (verb === 'respond') {
      const index = Number(arg);
      responded.add(index);
      news[index - 1]!.answer.resolve({ sessionId: `new-${index}` });
    } else if (verb === 'replay') {
      const load = loads.get(`saved-${arg}`)!;
      load.replayed = true;
      void h.client().sessionUpdate({
        sessionId: `saved-${arg}`,
        update: commandsUpdate(`saved-${arg}`),
      });
    } else if (verb === 'loaded') {
      loads.get(`saved-${arg}`)!.answer.resolve({});
    } else if (verb === 'stray') {
      stray = true;
      void h.client().sessionUpdate({ sessionId: 'stray', update: commandsUpdate('stray') });
    }
    await settle();
    failure = await check();
    if (failure) break;
  }

  if (!failure && enabledAfter(script).length > 0) {
    failure = `ordering ended early: ${enabledAfter(script).join(', ')} still possible`;
  }

  /** At the end: every start succeeded with its own id, updates went to their owners. */
  const finish = async (): Promise<string | null> => {
    for (const chat of chats) {
      const result = results.get(chat.id) as
        | { success: boolean; data?: { sessionId: string } }
        | undefined;
      if (!result) return `${chat.id} never finished starting`;
      // A stray during a load that replayed on its own id is dropped; the load succeeds.
      if (!result.success) return `${chat.id} failed to start: ${JSON.stringify(result)}`;
      const sessionId = result.data!.sessionId;
      const want = chat.kind === 'load' ? [savedSession(chat)] : minted();
      if (!want.includes(sessionId)) return `${chat.id} started on ${sessionId}`;
      // Each chat saw exactly its own session's command list: early updates of a new session
      // are kept (not dropped, not given to a loading chat), the stray one reached nobody.
      const names = commandNames(rt, chat.id);
      if (JSON.stringify(names) !== JSON.stringify([`from-${sessionId}`])) {
        return `${chat.id} (${sessionId}) has commands ${JSON.stringify(names)}`;
      }
      h.agent.prompt.mockClear();
      await rt.sendPrompt(chat.id, { text: `for ${chat.id}` });
      await settle();
      const sent = h.agent.prompt.mock.calls.map(([request]) => request.sessionId);
      if (JSON.stringify(sent) !== JSON.stringify([sessionId])) {
        return `${chat.id}'s prompt went to ${JSON.stringify(sent)}`;
      }
    }
    return check();
  };

  return {
    failure,
    finish,
    dispose: async () => {
      for (const call of news) call.answer.resolve({ sessionId: 'late' });
      for (const load of loads.values()) load.answer.resolve({});
      await rt.dispose();
    },
  };
}
