/**
 * #3623: a permission request is cleared when the session that waits for its answer is done,
 * and only then. Requests of child (subagent) sessions share the parent conversation's list.
 */
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import { FakeAcpAgent, makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { AcpRuntime } from './runtime';

const CANCELLED = { outcome: { outcome: 'cancelled' } };

/** `_meta.test` turns a tool call into the launch or end of a background subagent. */
function enrich(event: NormalizedEvent, raw: SessionUpdate): NormalizedEvent {
  const test = (raw as { _meta?: { test?: { agentId: string } } })._meta?.test;
  if (!test) return event;
  if (event.kind === 'tool_call') {
    return {
      kind: 'subagent',
      toolCallId: event.toolCallId,
      agentId: test.agentId,
      title: 'Agent',
      status: 'in_progress',
      parentToolCallId: null,
      background: true,
    };
  }
  return { kind: 'subagent_update', agentId: test.agentId, status: 'completed' };
}

async function chat() {
  const agent = new FakeAcpAgent();
  const h = makeAcpHarness({
    acpBehavior: {
      buildSpawn: () => ({ command: '/fake/node', args: ['agent.js'], env: {} }),
      connect: agent.behavior.connect,
      enrich,
    },
    lifecycle: { connectionIdleTtlMs: 60_000 },
  });
  const rt = new AcpRuntime(h.deps);
  expect(await rt.startSession(makeStartInput({ conversationId: 'conv-a' }), 'fresh')).toEqual(
    ok({ sessionId: 'session-1' })
  );
  const client = () => agent.capturedClient!;
  const update = (sessionUpdate: string, fields: Record<string, unknown>) =>
    client().sessionUpdate({
      sessionId: 'session-1',
      update: { sessionUpdate, ...fields } as unknown as SessionUpdate,
    });
  const reportChild = (state: Record<string, string>) =>
    update('subagent_update', { sessionId: 'child-1', state });
  const launchAgent = (agentId: string) =>
    update('tool_call', {
      toolCallId: `launch-${agentId}`,
      title: 'Agent',
      status: 'pending',
      _meta: { test: { agentId } },
    });
  const finishAgent = (agentId: string) =>
    update('tool_call_update', {
      toolCallId: `launch-${agentId}`,
      status: 'completed',
      _meta: { test: { agentId } },
    });
  const ask = (sessionId: string) =>
    client().requestPermission({
      sessionId,
      toolCall: { toolCallId: `tool-${sessionId}` },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
  const state = () => rt.getSessionState('conv-a');
  const pending = () => state().pendingPermissions;
  return { agent, rt, reportChild, launchAgent, finishAgent, ask, state, pending };
}

async function workingChat() {
  const c = await chat();
  const turn = deferred<{ stopReason: 'end_turn' }>();
  c.agent.prompt.mockImplementationOnce(() => turn.promise);
  await c.rt.sendPrompt('conv-a', { text: 'work' });
  await vi.waitFor(() => expect(c.agent.prompt).toHaveBeenCalledOnce());
  const endTurn = async () => {
    turn.resolve({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(c.state().activeTurnId).toBeNull());
  };
  return { ...c, endTurn };
}

async function workingChatWithChild() {
  const c = await workingChat();
  await c.reportChild({ state: 'running' });
  return c;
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

  it('answers the turn’s own request as cancelled when its launched child has a session', async () => {
    const { rt, launchAgent, reportChild, ask, pending, endTurn } = await workingChat();
    await launchAgent('child-1');
    await reportChild({ state: 'running' });
    const own = ask('session-1');
    await vi.waitFor(() => expect(pending()).toHaveLength(1));

    await endTurn();

    expect(pending()).toEqual([]);
    await expect(own).resolves.toEqual(CANCELLED);
    await rt.dispose();
  });

  it('answers a late request of an idle child, in an idle chat, as cancelled', async () => {
    const { rt, reportChild, ask, state, endTurn } = await workingChatWithChild();
    await reportChild({ state: 'idle', stopReason: 'end_turn' });
    await endTurn();

    const late = ask('child-1');

    expect(state()).toMatchObject({ pendingPermissions: [], canCancel: false });
    await expect(late).resolves.toEqual(CANCELLED);
    await rt.dispose();
  });

  it('takes a resumed child’s early request during a turn, and cancels it when all ends', async () => {
    const { rt, reportChild, ask, pending, endTurn } = await workingChatWithChild();
    await reportChild({ state: 'idle', stopReason: 'end_turn' });
    const early = ask('child-1');
    await vi.waitFor(() => expect(pending()).toHaveLength(1));

    await endTurn();

    expect(pending()).toEqual([]);
    await expect(early).resolves.toEqual(CANCELLED);
    await rt.dispose();
  });

  it('ends an idle chat’s agent turn once the background agent that may have asked is done', async () => {
    const { agent, rt, launchAgent, finishAgent, ask, state } = await chat();
    await launchAgent('agent-1');
    const request = ask('session-1');
    await vi.waitFor(() => expect(state().pendingPermissions).toHaveLength(1));
    await rt.sendPrompt('conv-a', { text: 'next' });
    // The agent's quiet period passes while the request waits.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(state()).toMatchObject({ agentTurnActive: true, pendingPermissions: [{}] });

    await finishAgent('agent-1');

    expect(state().pendingPermissions).toEqual([]);
    await expect(request).resolves.toEqual(CANCELLED);
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledOnce(), { timeout: 2000 });
    expect(state().agentTurnActive).toBe(false);
    await rt.dispose();
  });
});
