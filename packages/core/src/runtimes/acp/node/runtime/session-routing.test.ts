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
import { HANDSHAKE_REQUEST_TIMEOUT_MS } from './session-materializer';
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

  it('keeps the handshake until an aborted load settles, and fences its late updates', async () => {
    // Review of #3612: abort a restore whose `session/load` the agent is still running, start a
    // new chat at once, then let the old load finish and replay.
    const intents = createMemorySessionIntentStore();
    const h = makeAcpHarness({
      lifecycle: { connectionIdleTtlMs: 60_000, activationDrainTimeoutMs: 20 },
      intents,
    });
    const rt = new AcpRuntime(h.deps);
    const load = deferred<Record<string, never>>();
    h.agent.loadSession.mockImplementationOnce(async () => load.promise);
    const startB = rt.startSession(
      makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' }),
      'resume'
    );
    await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledOnce());
    const stopping = rt.terminateSession('conv-b');
    expect((await startB).success).toBe(false);

    h.agent.newSession.mockImplementationOnce(async () => {
      await h
        .client()
        .sessionUpdate({ sessionId: 'session-a', update: commandsUpdate('session-a') });
      return { sessionId: 'session-a' };
    });
    const startA = rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh');
    await settle();
    // The agent is still running B's load: A's session/new must wait for it.
    expect(h.agent.newSession).not.toHaveBeenCalled();

    await h.client().sessionUpdate({ sessionId: 'session-b', update: commandsUpdate('session-b') });
    load.resolve({});
    expect(await startA).toEqual(ok({ sessionId: 'session-a' }));
    await stopping;
    // B's late replay reached nobody; A got only its own commands. B was terminated, so its
    // intent is gone; it never names A's session.
    expect(commandNames(rt, 'conv-a')).toEqual(['from-session-a']);
    expect([undefined, 'session-b']).toContain(
      intents.snapshot().find((i) => i.conversationId === 'conv-b')?.sessionId
    );
    expect(intents.snapshot().find((i) => i.conversationId === 'conv-a')?.sessionId).toBe(
      'session-a'
    );
    await rt.dispose();
  });

  it('fences a late session from an aborted session/new off the next load', async () => {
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
    // Not adopted, and not mistaken for B's replay under another id.
    expect(await startB).toEqual(ok({ sessionId: 'session-b' }));
    expect(commandNames(rt, 'conv-b')).toEqual([]);
    await stopping;
    await rt.dispose();
  });

  it('bounds a hung session/load: Retry error, and the agent is replaced for the next chat', async () => {
    vi.useFakeTimers();
    const h = makeAcpHarness({ lifecycle: { connectionIdleTtlMs: 600_000 } });
    const rt = new AcpRuntime(h.deps);
    try {
      h.agent.loadSession.mockImplementationOnce(() => new Promise(() => {}));
      const startB = rt.startSession(
        makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' }),
        'resume'
      );
      await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledOnce());
      const startA = rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh');
      await vi.advanceTimersByTimeAsync(HANDSHAKE_REQUEST_TIMEOUT_MS);
      expect(await startB).toMatchObject({
        success: false,
        error: {
          type: 'invalid_state',
          message: expect.stringContaining('did not answer session/load within 60 seconds'),
        },
      });
      // The hung agent is ended; A, which waited behind it, starts on a fresh process.
      expect(h.children[0]!.kill).toHaveBeenCalled();
      expect(await startA).toEqual(ok({ sessionId: 'session-1' }));
      expect(h.children).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      await rt.dispose();
    }
  });

  it('a retry of a timed-out load never receives the old load’s late replay (Greptile 1)', async () => {
    vi.useFakeTimers();
    const h = makeAcpHarness({ lifecycle: { connectionIdleTtlMs: 600_000 } });
    const rt = new AcpRuntime(h.deps);
    const input = makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' });
    try {
      const old = deferred<Record<string, never>>();
      h.agent.loadSession.mockImplementationOnce(() => old.promise);
      const first = rt.startSession(input, 'resume');
      await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledOnce());
      const oldClient = h.client();
      await vi.advanceTimersByTimeAsync(HANDSHAKE_REQUEST_TIMEOUT_MS + 10_000);
      expect((await first).success).toBe(false);

      // Retry: its replay arrives, then the old load (still running) replays late.
      const retry = deferred<Record<string, never>>();
      h.agent.loadSession.mockImplementationOnce(async () => {
        await h.client().sessionUpdate({ sessionId: 'session-b', update: commandsUpdate('retry') });
        return retry.promise;
      });
      const second = rt.startSession(input, 'resume');
      await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledTimes(2));
      await oldClient.sessionUpdate({ sessionId: 'session-b', update: commandsUpdate('old') });
      old.resolve({});
      retry.resolve({});
      expect(await second).toEqual(ok({ sessionId: 'session-b' }));
      expect(commandNames(rt, 'conv-b')).toEqual(['from-retry']);
    } finally {
      vi.useRealTimers();
      await rt.dispose();
    }
  });

  it('late traffic of an abandoned session/new never fails another chat’s load (Greptile 2)', async () => {
    vi.useFakeTimers();
    const h = makeAcpHarness({
      lifecycle: { connectionIdleTtlMs: 600_000, activationDrainTimeoutMs: 20 },
    });
    const rt = new AcpRuntime(h.deps);
    try {
      h.agent.newSession.mockImplementationOnce(() => new Promise(() => {}));
      const startA = rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh');
      await vi.waitFor(() => expect(h.agent.newSession).toHaveBeenCalledOnce());
      const oldClient = h.client();
      const killing = rt.terminateSession('conv-a');
      expect((await startA).success).toBe(false);
      await killing;
      await vi.advanceTimersByTimeAsync(HANDSHAKE_REQUEST_TIMEOUT_MS + 10_000);

      // B restores an empty session (nothing to replay) while A's request, never answered,
      // announces commands on the session it is creating.
      const load = deferred<Record<string, never>>();
      h.agent.loadSession.mockImplementationOnce(() => load.promise);
      const startB = rt.startSession(
        makeStartInput({ conversationId: 'conv-b', sessionId: 'session-b' }),
        'resume'
      );
      await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledOnce());
      await oldClient.sessionUpdate({ sessionId: 'session-a', update: commandsUpdate('a') });
      load.resolve({});
      expect(await startB).toEqual(ok({ sessionId: 'session-b' }));
    } finally {
      vi.useRealTimers();
      await rt.dispose();
    }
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

  describe('every ordering of new, load, their updates and their responses on one process', () => {
    // A stray update (a session nobody owns) is placed at every point with two chats only;
    // with three it multiplies the orderings without reaching a new code path.
    const scenarios: { name: string; chats: Chat[]; stray?: boolean }[] = [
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
      },
      {
        name: 'two new chats and a loading chat',
        chats: [
          { id: 'conv-a', kind: 'new' },
          { id: 'conv-b', kind: 'load' },
          { id: 'conv-c', kind: 'new' },
        ],
      },
    ];
    for (const { name, chats, stray = false } of scenarios) {
      it(`routes each update to its owner or drops it: ${name}`, async () => {
        const failures: string[] = [];
        let complete = 0;
        let nodes = 0;
        const explore = async (script: string[]): Promise<void> => {
          if (failures.length >= 3) return;
          nodes++;
          const run = await runScript(chats, script, stray);
          try {
            if (run.failure) {
              failures.push(`${script.join(' → ')}: ${run.failure}`);
              return;
            }
            if (run.enabled.length === 0) {
              const failure = await run.finish();
              complete++;
              if (failure) failures.push(`${script.join(' → ')}: ${failure}`);
            }
          } finally {
            await run.dispose();
          }
          for (const action of run.enabled) await explore([...script, action]);
        };
        await explore([]);
        expect(failures).toEqual([]);
        // Guards the enumeration itself: it reached complete orderings, and every prefix ran.
        expect(complete).toBeGreaterThan(chats.length);
        expect(nodes).toBeGreaterThan(complete);
      }, 120_000);
    }
  });
});

type Chat = { id: string; kind: 'new' | 'load' };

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

  let failure: string | null = null;
  for (const action of script) {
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

  const enabled: string[] = [];
  if (!failure) {
    for (const chat of chats) if (!starts.has(chat.id)) enabled.push(`start:${chat.id}`);
    news.forEach((call, i) => {
      if (!call.early) enabled.push(`early:${i + 1}`);
      if (!responded.has(i + 1)) enabled.push(`respond:${i + 1}`);
    });
    for (const chat of chats) {
      const load = loads.get(savedSession(chat));
      if (!load) continue;
      if (!load.replayed) enabled.push(`replay:${chat.id}`);
      else if (!script.includes(`loaded:${chat.id}`)) enabled.push(`loaded:${chat.id}`);
    }
    if (withStray && !stray && starts.size > 0) enabled.push('stray');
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
    enabled,
    finish,
    dispose: async () => {
      for (const call of news) call.answer.resolve({ sessionId: 'late' });
      for (const load of loads.values()) load.answer.resolve({});
      await rt.dispose();
    },
  };
}
