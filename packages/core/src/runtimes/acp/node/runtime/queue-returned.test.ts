/**
 * Queued prompts that never reached the agent are kept for the user when its session ends
 * (issue #3614, CE-Q3), never sent into the dying session, and survive a restart.
 */
import { isOk } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { AcpRuntime } from './runtime';

const CONVERSATION = 'conv-returned';

function sentTexts(h: ReturnType<typeof makeAcpHarness>): string[] {
  return h.agent.prompt.mock.calls.map(([request]) =>
    request.prompt.map((block: { type: string; text?: string }) => block.text ?? '').join('')
  );
}

function state(rt: AcpRuntime) {
  return peek(rt.sessionLiveModels(CONVERSATION)!.states.state);
}

async function workingWithTwoQueued() {
  const h = makeAcpHarness({ lifecycle: { activationDrainTimeoutMs: 1000 } });
  const turn = deferred<{ stopReason: 'end_turn' }>();
  h.agent.prompt.mockImplementationOnce(async () => turn.promise);
  const rt = new AcpRuntime(h.deps);
  const input = makeStartInput({ conversationId: CONVERSATION });
  expect(isOk(await rt.startSession(input, 'resume'))).toBe(true);
  const first = rt.sendPrompt(CONVERSATION, { text: 'first' });
  await vi.waitFor(() => expect(h.agent.prompt).toHaveBeenCalledTimes(1));
  for (const text of ['queued one', 'queued two']) {
    expect(await rt.sendPrompt(CONVERSATION, { text })).toMatchObject({ data: { queued: true } });
  }
  return { h, rt, input, turn, first };
}

describe('queued prompts when the agent process exits', () => {
  it('keeps them for the user when the connection closes before the exit is seen', async () => {
    const { h, rt, turn, first } = await workingWithTwoQueued();
    h.agent.closeConnection(); // the SDK aborts its signal, then rejects the pending prompt
    turn.reject(new Error('ACP connection closed'));
    await first;
    h.lastChild.emitExit(1);
    await vi.waitFor(() => expect(state(rt)).toMatchObject({ suspended: true }));

    expect(sentTexts(h)).toEqual(['first']); // the in-flight prompt reached the agent; no other
    expect(state(rt)?.returnedPrompts?.map((prompt) => prompt.text)).toEqual([
      'queued one',
      'queued two',
    ]);
    await rt.dispose();
  });

  it('keeps them when the exit is seen first, and persists them until they are taken', async () => {
    const { h, rt, turn, first } = await workingWithTwoQueued();
    h.lastChild.emitExit(1);
    await vi.waitFor(() => expect(state(rt)).toMatchObject({ suspended: true }));
    h.agent.closeConnection();
    turn.reject(new Error('ACP connection closed'));
    await first;

    const returned = state(rt)?.returnedPrompts ?? [];
    expect(returned.map((prompt) => prompt.text)).toEqual(['queued one', 'queued two']);
    expect(sentTexts(h)).toEqual(['first']);
    await vi.waitFor(async () => {
      const listed = await h.deps.intents.list();
      expect(listed.success && listed.data[0]?.payload).toMatchObject({
        returnedPrompts: returned,
      });
    });

    expect(isOk(rt.takeReturnedPrompts(CONVERSATION, [returned[0]!.id]))).toBe(true);
    expect(state(rt)?.returnedPrompts?.map((prompt) => prompt.text)).toEqual(['queued two']);
    rt.takeReturnedPrompts(CONVERSATION, [returned[1]!.id]);
    expect(state(rt)?.returnedPrompts).toBeUndefined();
    await vi.waitFor(async () => {
      const listed = await h.deps.intents.list();
      expect(listed.success && listed.data[0]?.payload).not.toHaveProperty('returnedPrompts');
    });
    await rt.dispose();
  });

  it('restores them after the app quits and relaunches', async () => {
    const { h, rt, input, turn, first } = await workingWithTwoQueued();
    h.agent.closeConnection();
    turn.reject(new Error('ACP connection closed'));
    await first;
    h.lastChild.emitExit(1);
    await vi.waitFor(() => expect(state(rt)).toMatchObject({ suspended: true }));
    await rt.dispose();

    const relaunched = new AcpRuntime(h.deps);
    await relaunched.reconcile();
    expect(isOk(await relaunched.attachSession({ ...input, sessionId: 'session-1' }))).toBe(true);
    expect(state(relaunched)?.returnedPrompts?.map((prompt) => prompt.text)).toEqual([
      'queued one',
      'queued two',
    ]);
    expect(sentTexts(h)).toEqual(['first']);
    await relaunched.dispose();
  });
});

describe('queued prompts when the agent shuts itself down', () => {
  // A shutting-down agent ends its turn, is handed the next queued prompt, and exits without
  // taking it.
  async function handedThenClosed(order: 'close-first' | 'exit-first', agentReacts: boolean) {
    const { h, rt, turn, first } = await workingWithTwoQueued();
    const handed = deferred<{ stopReason: 'end_turn' }>();
    h.agent.prompt.mockImplementationOnce(async () => handed.promise);
    turn.resolve({ stopReason: 'end_turn' });
    await first;
    await vi.waitFor(() => expect(h.agent.prompt).toHaveBeenCalledTimes(2));
    if (agentReacts) {
      await h.client().sessionUpdate({
        sessionId: 'session-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'On it' } },
      });
    }
    if (order === 'exit-first') h.lastChild.emitExit(0);
    h.agent.closeConnection();
    handed.reject(new Error('ACP connection closed'));
    if (order === 'close-first') h.lastChild.emitExit(0);
    await vi.waitFor(() => expect(state(rt)).toMatchObject({ suspended: true }));
    const expected = agentReacts ? 1 : 2;
    await vi.waitFor(() => expect(state(rt)?.returnedPrompts).toHaveLength(expected));
    return { h, rt };
  }

  it.each(['close-first', 'exit-first'] as const)(
    'returns a handed prompt the agent never reacted to (%s)',
    async (order) => {
      const { h, rt } = await handedThenClosed(order, false);
      expect(sentTexts(h)).toEqual(['first', 'queued one']);
      expect(state(rt)?.returnedPrompts?.map((prompt) => prompt.text)).toEqual([
        'queued one',
        'queued two',
      ]);
      await rt.dispose();
    }
  );

  it('does not return a handed prompt the agent started answering', async () => {
    const { h, rt } = await handedThenClosed('close-first', true);
    expect(sentTexts(h)).toEqual(['first', 'queued one']);
    expect(state(rt)?.returnedPrompts?.map((prompt) => prompt.text)).toEqual(['queued two']);
    await rt.dispose();
  });
});

describe('queued prompts when the session ends otherwise', () => {
  it('stopping the session returns them instead of sending them into the teardown', async () => {
    const { h, rt, turn, first } = await workingWithTwoQueued();
    h.agent.cancel.mockImplementation(async () => turn.resolve({ stopReason: 'end_turn' }));
    await rt.stopSession(CONVERSATION);
    await first;
    expect(sentTexts(h)).toEqual(['first']);
    expect(state(rt)?.returnedPrompts?.map((prompt) => prompt.text)).toEqual([
      'queued one',
      'queued two',
    ]);
    await rt.dispose();
  });

  it('quitting returns them and saves them', async () => {
    const { h, rt, input, turn } = await workingWithTwoQueued();
    h.agent.cancel.mockImplementation(async () => turn.resolve({ stopReason: 'end_turn' }));
    await rt.dispose();
    expect(sentTexts(h)).toEqual(['first']);

    const relaunched = new AcpRuntime(h.deps);
    await relaunched.reconcile();
    await relaunched.attachSession({ ...input, sessionId: 'session-1' });
    expect(state(relaunched)?.returnedPrompts?.map((prompt) => prompt.text)).toEqual([
      'queued one',
      'queued two',
    ]);
    await relaunched.dispose();
  });
});
