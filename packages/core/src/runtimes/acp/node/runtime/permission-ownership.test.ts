/**
 * #3623: a permission request is cleared when the session that waits for its answer is done,
 * and only then. Requests of child (subagent) sessions share the parent conversation's list.
 */
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { AcpRuntime } from './runtime';

const CANCELLED = { outcome: { outcome: 'cancelled' } };

async function workingChatWithChild() {
  const h = makeAcpHarness({ lifecycle: { connectionIdleTtlMs: 60_000 } });
  const rt = new AcpRuntime(h.deps);
  expect(await rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh')).toEqual(
    ok({ sessionId: 'session-1' })
  );
  const turn = deferred<{ stopReason: 'end_turn' }>();
  h.agent.prompt.mockImplementationOnce(() => turn.promise);
  await rt.sendPrompt('conv-a', { text: 'work' });
  await vi.waitFor(() => expect(h.agent.prompt).toHaveBeenCalledOnce());

  const reportChild = (state: Record<string, string>) =>
    h.client().sessionUpdate({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-1',
        state,
      } as unknown as SessionUpdate,
    });
  const ask = (sessionId: string) =>
    h.client().requestPermission({
      sessionId,
      toolCall: { toolCallId: `tool-${sessionId}` },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
  const pending = () => rt.getSessionState('conv-a').pendingPermissions;
  const endTurn = async () => {
    turn.resolve({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(rt.getSessionState('conv-a').activeTurnId).toBeNull());
  };
  await reportChild({ state: 'running' });
  return { rt, reportChild, ask, pending, endTurn };
}

describe('permission requests and the session that owns them', () => {
  it('a running background subagent’s request stays answerable after the parent turn', async () => {
    const { rt, ask, pending, endTurn } = await workingChatWithChild();
    const own = ask('session-1');
    await vi.waitFor(() => expect(pending()).toHaveLength(1));
    const child = ask('child-1');
    await vi.waitFor(() => expect(pending()).toHaveLength(2));

    await endTurn();

    await expect(own).resolves.toEqual(CANCELLED);
    expect(pending()).toHaveLength(1);
    expect(rt.resolvePermission('conv-a', pending()[0]!.requestId, 'allow')).toEqual(ok());
    await expect(child).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    await rt.dispose();
  });

  it('cancels a child’s request when the child goes idle', async () => {
    const { rt, reportChild, ask, pending, endTurn } = await workingChatWithChild();
    const child = ask('child-1');
    await vi.waitFor(() => expect(pending()).toHaveLength(1));
    await endTurn();
    expect(pending()).toHaveLength(1);

    await reportChild({ state: 'idle', stopReason: 'end_turn' });

    await expect(child).resolves.toEqual(CANCELLED);
    expect(pending()).toEqual([]);
    await rt.dispose();
  });

  it('answers a request that arrives after the turn, in an idle chat, as cancelled', async () => {
    const { rt, reportChild, ask, pending, endTurn } = await workingChatWithChild();
    await reportChild({ state: 'idle', stopReason: 'end_turn' });
    await endTurn();

    await expect(ask('session-1')).resolves.toEqual(CANCELLED);
    expect(pending()).toEqual([]);
    await rt.dispose();
  });
});
