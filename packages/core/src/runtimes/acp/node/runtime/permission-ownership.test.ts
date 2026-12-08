/**
 * #3623: a permission request is cleared when the session that waits for its answer is done,
 * and only then. Requests of child (subagent) sessions share the parent conversation's list.
 */
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import { FakeAcpAgent, makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { AcpRuntime } from './runtime';

const CANCELLED = { outcome: { outcome: 'cancelled' } };

interface TestAgent {
  agentId?: string;
  /** The event that ends the agent; a `subagent_update` unless named. */
  end?: { kind: 'subagent' | 'subagent_update'; status: 'completed' | 'failed' };
}

/** `_meta.test` turns a tool call into the launch or end of a background subagent. */
function enrich(event: NormalizedEvent, raw: SessionUpdate): NormalizedEvent {
  const test = (raw as { _meta?: { test?: TestAgent } })._meta?.test;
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
  if (event.kind !== 'tool_update') return event;
  const { kind, status } = test.end ?? { kind: 'subagent_update', status: 'completed' };
  const ids = { toolCallId: event.toolCallId, ...(test.agentId ? { agentId: test.agentId } : {}) };
  return kind === 'subagent'
    ? { kind, ...ids, operation: 'update', title: 'Agent', status, parentToolCallId: null }
    : { kind, ...ids, status };
}

async function chat(agent = new FakeAcpAgent(), start: 'fresh' | 'resume' = 'fresh') {
  const h = makeAcpHarness({
    acpBehavior: {
      buildSpawn: () => ({ command: '/fake/node', args: ['agent.js'], env: {} }),
      connect: agent.behavior.connect,
      enrich,
    },
    lifecycle: { connectionIdleTtlMs: 60_000 },
  });
  const rt = new AcpRuntime(h.deps);
  const input = makeStartInput({
    conversationId: 'conv-a',
    ...(start === 'resume' ? { sessionId: 'session-1' } : {}),
  });
  expect(await rt.startSession(input, start)).toEqual(ok({ sessionId: 'session-1' }));
  const client = () => agent.capturedClient!;
  const update = (
    sessionUpdate: string,
    fields: Record<string, unknown>,
    sessionId = 'session-1'
  ) =>
    client().sessionUpdate({
      sessionId,
      update: { sessionUpdate, ...fields } as unknown as SessionUpdate,
    });
  const reportChild = (state: Record<string, string>) =>
    update('subagent_update', { sessionId: 'child-1', state });
  const launchAgent = (agentId: string, sessionId?: string) =>
    update(
      'tool_call',
      {
        toolCallId: `launch-${agentId}`,
        title: 'Agent',
        status: 'pending',
        _meta: { test: { agentId } },
      },
      sessionId
    );
  const finishAgent = (agentId: string, test: TestAgent = { agentId }, sessionId?: string) =>
    update(
      'tool_call_update',
      {
        toolCallId: `launch-${agentId}`,
        status: test.end?.status ?? 'completed',
        _meta: { test },
      },
      sessionId
    );
  const ask = (sessionId: string) =>
    client().requestPermission({
      sessionId,
      toolCall: { toolCallId: `tool-${sessionId}` },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
  const state = () => rt.getSessionState('conv-a');
  const pending = () => state().pendingPermissions;
  return { agent, rt, update, reportChild, launchAgent, finishAgent, ask, state, pending };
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
  return { ...c, endTurn, turn };
}

async function workingChatWithChild() {
  const c = await workingChat();
  await c.reportChild({ state: 'running' });
  return c;
}

describe('permission requests and the session that owns them', () => {
  it.each([
    { children: 1, permission: true, partial: false },
    { children: 1, permission: false, partial: true },
    { children: 0, permission: true, partial: false },
    { children: 2, permission: true, partial: true },
    { children: 1, permission: false, partial: false },
  ])(
    'a lost session retains only stopped children ($children children, permission: $permission, partial output: $partial)',
    async ({ children, permission, partial }) => {
      const { rt, agent, ask, pending, state, turn, update } = await workingChat();
      try {
        if (partial)
          await update('agent_message_chunk', { content: { type: 'text', text: 'Started' } });
        const ids = Array.from({ length: children }, (_, i) => `child-${i + 1}`);
        for (const id of ids)
          await update('subagent_update', { sessionId: id, state: { state: 'running' } });
        const rows = ids.map((sessionId) => ({ kind: 'subagent-session', sessionId }));
        const messages = partial ? [{ text: 'work' }, { text: 'Started' }] : [{ text: 'work' }];
        expect(state().transcript?.activeTurn?.items).toMatchObject([
          ...messages,
          ...rows.map((row) => ({ ...row, state: 'running' })),
        ]);
        const requests = permission ? ['session-1', ...ids].map(ask) : [];
        await vi.waitFor(() => expect(pending()).toHaveLength(requests.length));
        await rt.sendPrompt('conv-a', { text: 'not sent' });
        turn.reject({ code: -32002, data: { sessionId: 'session-1' } });
        await vi.waitFor(() => expect(state().suspended).toBe(true));
        expect(await Promise.all(requests)).toEqual(requests.map(() => CANCELLED));
        expect(pending()).toEqual([]);
        for (const sessionId of ids) expect(agent.cancel).toHaveBeenCalledWith({ sessionId });
        const interrupted = partial || permission;
        const failed = {
          outcome: { kind: 'error', reason: 'prompt_failed' },
          items: [
            ...messages,
            ...rows.map((row) => ({ ...row, state: 'idle', outcome: 'cancelled' })),
          ],
        };
        expect(await rt.loadHistory('conv-a')).toMatchObject({
          data: { kind: 'available', turns: interrupted ? [failed] : [] },
        });
        const returned = peek(rt.sessionLiveModels('conv-a')!.states.state)?.returnedPrompts;
        expect(returned?.map((p) => p.text)).toEqual(
          interrupted ? ['not sent'] : ['work', 'not sent']
        );
        expect(agent.prompt).toHaveBeenCalledOnce();
      } finally {
        await rt.dispose();
      }
    }
  );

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

  it.each([
    { kind: 'subagent', status: 'completed', named: true },
    { kind: 'subagent', status: 'completed', named: false },
    { kind: 'subagent', status: 'failed', named: false },
    { kind: 'subagent_update', status: 'completed', named: false },
    { kind: 'subagent_update', status: 'failed', named: false },
  ] as const)(
    'cancels a child’s request when its agent ends ($kind $status, agent id: $named)',
    async ({ kind, status, named }) => {
      const c = await workingChat();
      await c.launchAgent('child-1');
      await c.reportChild({ state: 'running' });
      await c.launchAgent('agent-2');
      const child = c.ask('child-1');
      await vi.waitFor(() => expect(c.pending()).toHaveLength(1));
      await c.endTurn();
      expect(c.pending()).toHaveLength(1);

      await c.finishAgent('child-1', {
        ...(named ? { agentId: 'child-1' } : {}),
        end: { kind, status },
      });

      expect(c.state()).toMatchObject({ pendingPermissions: [], backgroundAgentCount: 1 });
      await expect(child).resolves.toEqual(CANCELLED);
      await c.rt.dispose();
    }
  );

  it('cancels the request of a finished child when its end is reported again', async () => {
    const c = await workingChat();
    await c.launchAgent('child-1');
    await c.reportChild({ state: 'running' });
    await c.launchAgent('agent-2');
    const end = { end: { kind: 'subagent', status: 'completed' } } as const;
    await c.finishAgent('child-1', end);
    // The child resumes and asks before its `running` update.
    const child = c.ask('child-1');
    await vi.waitFor(() => expect(c.pending()).toHaveLength(1));

    await c.finishAgent('child-1', end);

    expect(c.pending()).toEqual([]);
    await expect(child).resolves.toEqual(CANCELLED);
    await c.endTurn();
    await c.rt.dispose();
  });

  it('cancels a nested child’s request when the child that launched it reports its end', async () => {
    const c = await workingChatWithChild();
    await c.launchAgent('child-2', 'child-1');
    await c.update(
      'subagent_update',
      { sessionId: 'child-2', state: { state: 'running' } },
      'child-1'
    );
    const nested = c.ask('child-2');
    await vi.waitFor(() => expect(c.pending()).toHaveLength(1));
    await c.endTurn();
    expect(c.pending()).toHaveLength(1);

    await c.finishAgent('child-2', { end: { kind: 'subagent', status: 'completed' } }, 'child-1');

    expect(c.state()).toMatchObject({ pendingPermissions: [], backgroundAgentCount: 1 });
    await expect(nested).resolves.toEqual(CANCELLED);
    await c.rt.dispose();
  });

  it('cancels the request of a child that the end of a replay settles', async () => {
    const agent = new FakeAcpAgent();
    let child: unknown;
    agent.loadSession.mockImplementationOnce(async () => {
      const client = agent.capturedClient!;
      const announce = (sessionId: string, state?: { state: string }) =>
        client.sessionUpdate({
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId,
            ...(state ? { state } : {}),
          } as unknown as SessionUpdate,
        });
      // Announced without a state and never heard of again: its run was cut off.
      await announce('child-1');
      await announce('child-2', { state: 'running' });
      child = client.requestPermission({
        sessionId: 'child-1',
        toolCall: { toolCallId: 'tool-child-1' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
      return {};
    });

    const c = await chat(agent, 'resume');

    expect(c.state()).toMatchObject({ pendingPermissions: [], backgroundAgentCount: 1 });
    await expect(child).resolves.toEqual(CANCELLED);
    await c.rt.dispose();
  });
});
