/**
 * Minimal variant (issue #3614): queued prompts the agent exited without getting are returned
 * once, in order, held until the composer removes them. They are written with the conversation's
 * intent, so a restart keeps them. What still behaves as before is pinned down at the end.
 */
import { createScope } from '@emdash/shared/concurrency';
import { deferred } from '@emdash/shared/testing';
import { observe, peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import { FakeAcpAgent, makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { AcpRuntime } from './runtime';

const CONVERSATION = 'conv-returned';

function sentTexts(h: ReturnType<typeof makeAcpHarness>): string[] {
  return h.agent.prompt.mock.calls.map(([request]) =>
    request.prompt.map((block: { type: string; text?: string }) => block.text ?? '').join('')
  );
}

const state = (rt: AcpRuntime) => peek(rt.sessionLiveModels(CONVERSATION)!.states.state);
const returnedTexts = (rt: AcpRuntime) =>
  state(rt)?.returnedPrompts?.map((prompt) => prompt.text) ?? [];

/** Event-loop turns, not wall-clock time. */
async function turns(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Each change of the published list of returned prompts. */
function publishedReturns(rt: AcpRuntime): string[][] {
  const seen: string[][] = [];
  observe(
    rt.sessionLiveModels(CONVERSATION)!.states.state,
    (snapshot) => {
      const texts = snapshot.value?.returnedPrompts?.map((prompt) => prompt.text);
      if (texts?.length && JSON.stringify(texts) !== JSON.stringify(seen.at(-1))) seen.push(texts);
    },
    { scope: createScope({ label: 'test-returned' }) }
  );
  return seen;
}

async function workingWithTwoQueued() {
  const h = makeAcpHarness({ lifecycle: { activationDrainTimeoutMs: 1000 } });
  const turn = deferred<{ stopReason: 'end_turn' }>();
  h.agent.prompt.mockImplementationOnce(async () => turn.promise);
  const rt = new AcpRuntime(h.deps);
  const input = makeStartInput({ conversationId: CONVERSATION });
  await rt.startSession(input, 'resume');
  const first = rt.sendPrompt(CONVERSATION, { text: 'first' });
  await vi.waitFor(() => expect(h.agent.prompt).toHaveBeenCalledTimes(1));
  for (const text of ['queued one', 'queued two']) {
    expect(await rt.sendPrompt(CONVERSATION, { text })).toMatchObject({ data: { queued: true } });
  }
  const kill = async () => {
    h.agent.closeConnection();
    turn.reject(new Error('ACP connection closed'));
    await first;
    h.lastChild.emitExit(1);
    await vi.waitFor(() => expect(returnedTexts(rt)).toHaveLength(2));
  };
  return { h, rt, input, turn, first, kill };
}

/** The first answer ends, the agent is handed `queued one` and says nothing. */
async function handedSilently() {
  const queued = await workingWithTwoQueued();
  const handed = deferred<{ stopReason: 'end_turn' }>();
  queued.h.agent.prompt.mockImplementationOnce(async () => handed.promise);
  queued.turn.resolve({ stopReason: 'end_turn' });
  await queued.first;
  await vi.waitFor(() => expect(queued.h.agent.prompt).toHaveBeenCalledTimes(2));
  const close = () => {
    queued.h.agent.closeConnection();
    handed.reject(new Error('ACP connection closed'));
  };
  return { ...queued, close, handed };
}

describe('kept: returned once, in order, when the agent exits', () => {
  it('ends the session once per exit', async () => {
    const { rt, kill } = await workingWithTwoQueued();
    const manager = (rt as unknown as { manager: { stop: (...args: unknown[]) => unknown } })
      .manager;
    const stop = vi.spyOn(manager, 'stop');
    await kill();
    expect(stop.mock.calls.filter(([, cause]) => cause === 'process-exited')).toHaveLength(1);
    await rt.dispose();
  });

  it('returns the queued prompts when the agent is killed', async () => {
    const { h, rt, kill } = await workingWithTwoQueued();
    await kill();
    expect(returnedTexts(rt)).toEqual(['queued one', 'queued two']);
    expect(sentTexts(h)).toEqual(['first']);
    await rt.dispose();
  });

  it('exit seen long before the pipe closes: the handed prompt too, published once in order', async () => {
    const { h, rt, close } = await handedSilently();
    const seen = publishedReturns(rt);
    h.lastChild.emitExit(0);
    await turns(20);
    close();
    await vi.waitFor(() => expect(returnedTexts(rt)).toHaveLength(2), { timeout: 3000 });
    expect(seen).toEqual([['queued one', 'queued two']]);
    await rt.dispose();
  });

  it('pipe closes only after the runtime stopped waiting: the handed prompt still comes back', async () => {
    const { h, rt, close } = await handedSilently();
    h.lastChild.emitExit(0);
    await vi.waitFor(() => expect(returnedTexts(rt)).toHaveLength(1), { timeout: 3000 });
    close();
    await turns(20);
    expect(returnedTexts(rt)).toEqual(['queued one', 'queued two']);
    await rt.dispose();
  });

  it('stated limit: a window that took the first batch gets the late one on its own', async () => {
    const { h, rt, close } = await handedSilently();
    h.lastChild.emitExit(0);
    await vi.waitFor(() => expect(returnedTexts(rt)).toEqual(['queued two']), { timeout: 3000 });
    rt.deleteQueuedPrompt(CONVERSATION, state(rt)!.returnedPrompts![0]!.id); // the window took it
    close(); // the handed prompt fails only now, after the runtime stopped waiting
    await vi.waitFor(() => expect(returnedTexts(rt)).toEqual(['queued one']));
    // The window appends it after `queued two`, already in its message box: the order limit.
    await rt.dispose();
  });

  it('a handed prompt the agent started answering is not returned', async () => {
    const { h, rt, close } = await handedSilently();
    await h.client().sessionUpdate({
      sessionId: 'session-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'On it' } },
    });
    close();
    h.lastChild.emitExit(0);
    await vi.waitFor(() => expect(returnedTexts(rt)).toEqual(['queued two']));
    await rt.dispose();
  });

  it('the composer takes them with deleteQueuedPrompt, after which they are gone', async () => {
    const { rt, kill } = await workingWithTwoQueued();
    await kill();
    for (const prompt of state(rt)!.returnedPrompts!)
      rt.deleteQueuedPrompt(CONVERSATION, prompt.id);
    expect(state(rt)?.returnedPrompts).toBeUndefined();
    await rt.dispose();
  });
});

const missingSession = { code: -32002, data: { sessionId: 'session-1' } };

describe('the adapter lives but the CLI session is gone', () => {
  it.each([{ queue: [] }, { queue: ['queued'] }])(
    'delivers the first follow-up after the provider reports its session exited (queue: $queue)',
    async ({ queue }) => {
      const agent = new FakeAcpAgent();
      const exited = new Error('session process died');
      const h = makeAcpHarness({
        acpBehavior: {
          buildSpawn: () => ({ command: '/fake/adapter', args: [] }),
          connect: agent.behavior.connect,
          isPromptSessionTerminated: (error) => error === exited,
        },
      });
      const rt = new AcpRuntime(h.deps);
      const turn = deferred<{ stopReason: 'end_turn' }>();
      const delivered: string[] = [];
      agent.prompt.mockReturnValueOnce(turn.promise).mockImplementation(async (request) => {
        if (!agent.loadSession.mock.calls.length) throw missingSession;
        delivered.push(request.prompt[0].text);
        return { stopReason: 'end_turn' };
      });
      try {
        await rt.startSession(makeStartInput({ conversationId: CONVERSATION }), 'resume');
        await rt.sendPrompt(CONVERSATION, { text: 'first' });
        for (const text of queue) await rt.sendPrompt(CONVERSATION, { text });
        turn.reject(exited);
        await vi.waitFor(() => expect(state(rt)?.isGenerating).toBe(false));
        expect(agent.loadSession).not.toHaveBeenCalled();
        expect(await rt.loadHistory(CONVERSATION)).toMatchObject({
          data: { turns: [{ items: [{ text: 'first' }], outcome: { reason: 'prompt_failed' } }] },
        });
        await rt.sendPrompt(CONVERSATION, { text: 'follow-up' });
        await vi.waitFor(() => expect(delivered).toEqual(['follow-up']));
        expect(returnedTexts(rt)).toEqual(queue);
        expect(agent.prompt).toHaveBeenCalledTimes(2);
        expect(agent.loadSession).toHaveBeenCalledOnce();
      } finally {
        await rt.dispose();
      }
    }
  );

  it('returns the refused head and the rest in order, then resumes only on the next send', async () => {
    const { rt, h, turn } = await workingWithTwoQueued();
    const [head, tail] = state(rt)!.queuedPrompts;
    const attachments = [{ type: 'attachment', id: 'asset', mimeType: 'image/png' }] as const;
    rt.editQueuedPrompt(CONVERSATION, head!.id, { text: 'A', attachments: [...attachments] });
    rt.editQueuedPrompt(CONVERSATION, tail!.id, { text: 'B edited', hiddenContext: 'context' });
    const queued = state(rt)!.queuedPrompts;
    const seen = publishedReturns(rt);
    // The real Claude adapter rejects the interrupted turn with an internal error;
    // only the subsequent prompt RPC identifies the missing session unambiguously.
    h.agent.prompt.mockRejectedValueOnce(new Error('adapter', { cause: missingSession }));
    turn.reject(
      Object.assign(new Error('The Claude Agent process exited unexpectedly'), { code: -32603 })
    );
    try {
      await vi.waitFor(() => expect(state(rt)?.suspended).toBe(true));
      expect(state(rt)?.returnedPrompts).toEqual(queued);
      expect(seen).toEqual([['A', 'B edited']]);
      expect(sentTexts(h)).toEqual(['first', 'A']);
      expect(await rt.loadHistory(CONVERSATION)).toMatchObject({
        data: {
          kind: 'available',
          turns: [
            { items: [{ text: 'first' }], outcome: { kind: 'error', reason: 'prompt_failed' } },
          ],
        },
      });
      expect(h.agent.loadSession).not.toHaveBeenCalled();
      expect(h.lastChild.kill).not.toHaveBeenCalled();
      for (const prompt of queued) rt.deleteQueuedPrompt(CONVERSATION, prompt.id);
      await rt.sendPrompt(CONVERSATION, { text: 'next' });
      expect(h.agent.loadSession).toHaveBeenCalledOnce();
      expect(sentTexts(h)).toEqual(['first', 'A', 'next']);
      expect(h.children).toHaveLength(1);
    } finally {
      await rt.dispose();
    }
  });

  it('returns a refused manual prompt without committing its optimistic user turn or retiring a sibling', async () => {
    const h = makeAcpHarness();
    const rt = new AcpRuntime(h.deps);
    try {
      await rt.startSession(makeStartInput({ conversationId: CONVERSATION }), 'resume');
      h.agent.newSession.mockResolvedValueOnce({ sessionId: 'sibling-session' });
      await rt.startSession(makeStartInput({ conversationId: 'sibling' }), 'resume');
      const observedCommitted: number[] = [];
      const scope = createScope();
      observe(
        rt.sessionLiveModels(CONVERSATION)!.states.state,
        ({ value }) => {
          const seq = value?.transcript?.lastCommittedTurnSeq;
          if (seq != null) observedCommitted.push(seq);
        },
        { scope }
      );
      // Some providers also reject closeSession for an unknown session. It cannot
      // serve as a prerequisite for the next load.
      h.agent.closeSession.mockRejectedValueOnce(missingSession);
      h.agent.prompt.mockRejectedValueOnce({ code: -32002, data: { uri: 'session-1' } });
      await rt.sendPrompt(CONVERSATION, { text: 'manual' });
      await vi.waitFor(() => expect(returnedTexts(rt)).toEqual(['manual']));
      expect(observedCommitted).toEqual([]);
      expect(h.agent.closeSession).not.toHaveBeenCalled();
      rt.deleteQueuedPrompt(CONVERSATION, state(rt)!.returnedPrompts![0]!.id);
      await rt.sendPrompt('sibling', { text: 'still here' });
      expect(h.agent.loadSession).not.toHaveBeenCalled();
      await rt.sendPrompt(CONVERSATION, { text: 'resubmitted' });
      expect(h.agent.loadSession).toHaveBeenCalledOnce();
      expect(sentTexts(h)).toEqual(['manual', 'still here', 'resubmitted']);
      await scope.dispose();
    } finally {
      await rt.dispose();
    }
  });

  it.each(['exit first', 'refusal first'])(
    'returns one batch when the adapter also exits: %s',
    async (order) => {
      const { rt, h, handed } = await handedSilently();
      const seen = publishedReturns(rt);
      const stop = vi.spyOn(rt.manager, 'stop');
      try {
        if (order === 'exit first') h.lastChild.emitExit(1);
        handed.reject(missingSession);
        if (order === 'refusal first') queueMicrotask(() => h.lastChild.emitExit(1));
        await vi.waitFor(() => expect(state(rt)?.suspended).toBe(true));
        expect(seen).toEqual([['queued one', 'queued two']]);
        expect(sentTexts(h)).toEqual(['first', 'queued one']);
        expect(stop).toHaveBeenCalledOnce();
      } finally {
        await rt.dispose();
      }
    }
  );

  it('returns an in-flight manual refusal before its queue when exit is reported first', async () => {
    const { rt, h, turn } = await workingWithTwoQueued();
    const seen = publishedReturns(rt);
    try {
      h.lastChild.emitExit(1);
      await turns(1); // process exit and the prompt rejection arrive on different IO callbacks
      turn.reject(missingSession);
      await vi.waitFor(() => expect(state(rt)?.suspended).toBe(true));
      expect(seen).toEqual([['first', 'queued one', 'queued two']]);
    } finally {
      await rt.dispose();
    }
  });

  it('retracts a refusal that settles after the adapter-exit hand-back window', async () => {
    const { rt, h, handed } = await handedSilently();
    try {
      h.lastChild.emitExit(1);
      await vi.waitFor(() => expect(state(rt)?.suspended).toBe(true), { timeout: 3000 });
      expect(returnedTexts(rt)).toEqual(['queued two']);
      handed.reject(missingSession);
      await vi.waitFor(() => expect(returnedTexts(rt)).toEqual(['queued one', 'queued two']));
      expect(state(rt)?.transcript).toMatchObject({ activeTurn: null, lastCommittedTurnSeq: 0 });
      expect(await rt.loadHistory(CONVERSATION)).toMatchObject({
        data: { kind: 'available', turns: [{ items: [{ text: 'first' }] }] },
      });
    } finally {
      await rt.dispose();
    }
  });

  it('does not return a dequeued prompt the provider answered before losing the session', async () => {
    const { rt, h, handed } = await handedSilently();
    try {
      await h.client().sessionUpdate({
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Started' },
        },
      });
      handed.reject(missingSession);
      await vi.waitFor(() => expect(returnedTexts(rt)).toEqual(['queued two']));
      expect(sentTexts(h)).toEqual(['first', 'queued one']);
      expect(await rt.loadHistory(CONVERSATION)).toMatchObject({
        data: {
          kind: 'available',
          turns: [
            { items: [{ text: 'first' }] },
            {
              items: [{ text: 'queued one' }, { text: 'Started' }],
              outcome: { kind: 'error', reason: 'prompt_failed' },
            },
          ],
        },
      });
    } finally {
      await rt.dispose();
    }
  });

  it.each([false, true])(
    'retracts a first refusal (provider echoed: %s) and can replace the unused session',
    async (echo) => {
      const h = makeAcpHarness();
      const rt = new AcpRuntime(h.deps);
      const turn = deferred<{ stopReason: 'end_turn' }>();
      try {
        await rt.startSession(makeStartInput({ conversationId: CONVERSATION }), 'resume');
        h.agent.prompt.mockReturnValueOnce(turn.promise);
        await rt.sendPrompt(CONVERSATION, { text: 'first manual' });
        expect(state(rt)?.transcript?.activeTurn?.items[0]).toMatchObject({ text: 'first manual' });
        if (echo)
          await h.client().sessionUpdate({
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'user_message_chunk',
              messageId: 'provider-echo',
              content: { type: 'text', text: 'first manual' },
            },
          });
        turn.reject(missingSession);
        await vi.waitFor(() => expect(returnedTexts(rt)).toEqual(['first manual']));
        expect
          .soft(state(rt)?.transcript)
          .toMatchObject({ lastCommittedTurnSeq: null, activeTurn: null });
        expect
          .soft(await rt.loadHistory(CONVERSATION))
          .toMatchObject({ data: { kind: 'available', turns: [] } });
        h.agent.loadSession.mockRejectedValueOnce(missingSession);
        h.agent.newSession.mockResolvedValueOnce({ sessionId: 'replacement' });
        expect(await rt.sendPrompt(CONVERSATION, { text: 'try again' })).toMatchObject({
          success: true,
        });
        expect(h.agent.prompt.mock.calls.at(-1)?.[0].sessionId).toBe('replacement');
      } finally {
        await rt.dispose();
      }
    }
  );

  it.each([
    { code: -32002, data: { uri: '/missing/file' } },
    { code: -32002, data: { uri: 'file:///missing.ts', sessionId: 'session-1' } },
    { code: -32002, data: { uri: 'mcp://docs/resource', sessionId: 'session-1' } },
    { code: -32002, data: { uri: 'other-session', sessionId: 'session-1' } },
    { code: -32002, data: { sessionId: 'other' } },
    { code: -32002, message: 'Resource not found' },
    { code: -32603, data: { sessionId: 'session-1' } },
  ])('ordinary turn failure ($code, $data) still drains the queue normally', async (error) => {
    const { rt, h, turn } = await workingWithTwoQueued();
    try {
      turn.reject(error);
      await vi.waitFor(() => expect(sentTexts(h)).toEqual(['first', 'queued one', 'queued two']));
      expect(returnedTexts(rt)).toEqual([]);
      expect(state(rt)?.lifecycle).toBe('ready');
      expect(h.agent.loadSession).not.toHaveBeenCalled();
    } finally {
      await rt.dispose();
    }
  });
});

describe('what this variant loses or leaves as before', () => {
  it('a renderer reload alone loses nothing: the runtime still holds them', async () => {
    const { rt, kill } = await workingWithTwoQueued();
    await kill();
    // A reloaded renderer reads the same live state again; nothing in the runtime changed.
    expect(returnedTexts(rt)).toEqual(['queued one', 'queued two']);
    await rt.dispose();
  });

  it.each(['app quit', 'runtime restart'])(
    '%s before the chat has taken them keeps them',
    async () => {
      const { h, rt, input, kill } = await workingWithTwoQueued();
      await kill();
      await rt.dispose(); // both end the runtime process that held them
      const relaunched = new AcpRuntime(h.deps);
      await relaunched.reconcile();
      await relaunched.attachSession({ ...input, sessionId: 'session-1' });
      // Held with the conversation's intent, so the next run publishes them again.
      expect(returnedTexts(relaunched)).toEqual(['queued one', 'queued two']);
      expect(sentTexts(h)).toEqual(['first']);
      await relaunched.dispose();
    }
  );

  it('as on main: stopping the chat with messages queued sends them into the teardown', async () => {
    const { h, rt, turn, first } = await workingWithTwoQueued();
    h.agent.cancel.mockImplementation(async () => turn.resolve({ stopReason: 'end_turn' }));
    await rt.stopSession(CONVERSATION);
    await first;
    expect(state(rt)?.returnedPrompts).toBeUndefined();
    expect(sentTexts(h).slice(0, 2)).toEqual(['first', 'queued one']);
    await rt.dispose();
  });

  it('as on main: quitting with the agent alive and two queued', async () => {
    const { h, rt, input, turn } = await workingWithTwoQueued();
    h.agent.cancel.mockImplementation(async () => turn.resolve({ stopReason: 'end_turn' }));
    await rt.dispose();
    const relaunched = new AcpRuntime(h.deps);
    await relaunched.reconcile();
    await relaunched.attachSession({ ...input, sessionId: 'session-1' });
    // Teardown ends the turn and the queue continues into the session: both reach the agent.
    expect(sentTexts(h)).toEqual(['first', 'queued one', 'queued two']);
    expect(state(relaunched)?.returnedPrompts).toBeUndefined();
    await relaunched.dispose();
  });
});
