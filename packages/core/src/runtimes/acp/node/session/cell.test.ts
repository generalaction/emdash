import type { PermissionOptionKind } from '@agentclientprotocol/sdk';
import { isOk } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import { FakeAcpAgent } from '#runtimes/acp/node/acp-test-support';
import { SessionCell } from './cell';
import type { SessionCellDeps } from './cell-deps';
function makePendingCell(agent = new FakeAcpAgent(), deps: Partial<SessionCellDeps> = {}) {
  const cell = new SessionCell({
    conversationId: 'conv-1',
    providerId: 'claude',
    acpSessionId: 'session-1',
    agent,
    resolveAttachment: vi.fn().mockResolvedValue({ data: '', mimeType: 'image/png' }),
    logger: noopLogger,
    ...deps,
  });
  return { cell, agent };
}
function dispatchInitialPrompts(cell: SessionCell, prompts: readonly string[]) {
  const prepared = cell.prepareActivation(
    prompts.map((text) => ({ text })),
    false
  );
  if (!prepared.success) throw new Error('Expected the activation to prepare');
  prepared.data();
}
function makeCell(agent = new FakeAcpAgent()) {
  const result = makePendingCell(agent);
  const { cell } = result;
  cell.applySessionReady();
  return result;
}
describe('SessionCell prompts', () => {
  it('publishes idle notifications without generation, agent activity, or blocking prompts', async () => {
    const { cell, agent } = makeCell();
    agent.prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    try {
      cell.push({ kind: 'notification', title: 'Monitor expired', text: '12 events delivered' });
      expect(cell.history().active).toBeNull();
      expect(cell.history().committed[0].items[0].kind).toBe('notification');
      expect(cell.sessionState).toMatchObject({
        agentTurnActive: false,
        isGenerating: false,
        backgroundAgentCount: 0,
      });
      expect(cell.sessionState.transcript?.historyRevision).toBe(1);
      expect(await cell.prompt({ text: 'Next request' })).toEqual({
        success: true,
        data: { queued: false },
      });
      expect(agent.prompt).toHaveBeenCalledOnce();
    } finally {
      cell.dispose();
    }
  });

  it('keeps a pending prompt active when a monitor notification arrives', async () => {
    const { cell, agent } = makeCell();
    let finish!: (result: { stopReason: 'end_turn' }) => void;
    agent.prompt = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    try {
      const pending = cell.prompt({ text: 'Still working' });
      await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledOnce());
      const turnId = cell.history().active?.id;
      cell.push({ kind: 'notification', title: 'Monitor expired', text: '12 events delivered' });
      expect(cell.history().active?.id).toBe(turnId);
      expect(cell.history().committed).toEqual([]);
      expect(cell.sessionState.isGenerating).toBe(true);
      finish({ stopReason: 'end_turn' });
      await pending;
      expect(cell.history().committed[0].items.map((item) => item.kind)).toEqual([
        'message',
        'notification',
      ]);
      expect(cell.sessionState.isGenerating).toBe(false);
    } finally {
      cell.dispose();
    }
  });

  it('replays notifications without setting foreground activity', () => {
    const { cell } = makePendingCell();
    try {
      cell.beginReplay();
      cell.push({ kind: 'notification', title: 'Monitor event', text: 'Historical event' });
      cell.endReplay();
      cell.applySessionLoaded();
      expect(cell.history().active).toBeNull();
      expect(cell.history().committed[0].items[0].kind).toBe('notification');
      expect(cell.sessionState).toMatchObject({
        agentTurnActive: false,
        isGenerating: false,
        backgroundAgentCount: 0,
      });
    } finally {
      cell.dispose();
    }
  });

  it('settles subagents a replay announced without a state once it ends', () => {
    const { cell } = makePendingCell();
    try {
      // Codex announces a child cut off by a quit again on load, without `state`, and
      // sends nothing more for it; the same holds for a child that child started.
      cell.beginReplay();
      cell.push({ kind: 'subagent_session', sessionId: 'child-1', title: 'Explore' });
      cell.pushSubagent('child-1', { kind: 'subagent_session', sessionId: 'grandchild-1' });
      cell.push({ kind: 'subagent_session', sessionId: 'child-2', state: 'running' });
      cell.push({ kind: 'subagent_session', sessionId: 'child-2', title: 'Still going' });
      cell.endReplay();

      expect(cell.transcript.agents).toMatchObject([
        { agentId: 'child-1', status: 'failed' },
        { agentId: 'child-2', status: 'running' },
      ]);
      expect(cell.subagents.get('child-1')?.agents).toMatchObject([
        { agentId: 'grandchild-1', status: 'failed' },
      ]);
      expect(cell.subagents.row(cell.transcript, 'child-1')).toMatchObject({
        state: 'idle',
        outcome: 'cancelled',
      });
      expect(cell.sessionState.backgroundAgentCount).toBe(1);
    } finally {
      cell.dispose();
    }
  });

  it('publishes every subagent again once a replay ends', () => {
    const changed: Array<{ sessionId: string; replaying: boolean }> = [];
    const { cell } = makePendingCell(new FakeAcpAgent(), {
      callbacks: {
        onSubagentTranscriptChanged: (sessionId) =>
          changed.push({ sessionId, replaying: cell.sessionState.transcript === null }),
      },
    });
    try {
      cell.beginReplay();
      cell.push({
        kind: 'subagent_session',
        sessionId: 'child-1',
        title: 'Explore',
        state: 'running',
      });
      cell.pushSubagent('child-1', {
        kind: 'message',
        role: 'assistant',
        messageId: 'm1',
        text: 'Done.',
      });
      expect(changed.every((entry) => entry.replaying)).toBe(true);
      changed.length = 0;

      cell.endReplay();

      expect(changed).toEqual([{ sessionId: 'child-1', replaying: false }]);
    } finally {
      cell.dispose();
    }
  });

  it('rejects notifications outside a usable session just like other transcript events', () => {
    const { cell } = makePendingCell();
    try {
      cell.push({ kind: 'notification', title: 'Stale event', text: 'Do not reopen' });
      expect(cell.history()).toEqual({ committed: [], active: null });
    } finally {
      cell.dispose();
    }
  });

  it.each([false, true])(
    'defers prepared prompt dispatch until commit (resumed=%s)',
    async (resumed) => {
      const { cell, agent } = makePendingCell();
      agent.prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
      if (resumed) cell.beginReplay();
      try {
        const prepared = cell.prepareActivation([{ text: 'first' }, { text: 'second' }], resumed);
        expect(prepared.success).toBe(true);
        expect(agent.prompt).not.toHaveBeenCalled();
        expect(cell.prepareActivation([{ text: 'unexpected' }], resumed).success).toBe(false);
        if (!prepared.success) return;
        prepared.data();
        prepared.data();
        await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledTimes(2));
      } finally {
        cell.dispose();
      }
    }
  );

  it('invalidates prepared dispatch when the activation is disposed', () => {
    const { cell, agent } = makePendingCell();
    agent.prompt = vi.fn();
    const prepared = cell.prepareActivation([{ text: 'never send' }], false);
    expect(prepared.success).toBe(true);
    cell.dispose();
    if (prepared.success) prepared.data();
    expect(agent.prompt).not.toHaveBeenCalled();
  });

  it('keeps MCP startup failures out of transcript and agent activity', () => {
    const { cell } = makeCell();
    cell.push({ kind: 'mcp_startup_failure', server: 'docs', error: 'Connection refused' });
    expect(cell.mcpStartupFailures.get('docs')).toBe('Connection refused');
    expect(cell.history()).toEqual({ committed: [], active: null });
    expect(cell.sessionState.agentTurnActive).toBe(false);
    expect(cell.sessionState.isGenerating).toBe(false);
    expect(makeCell().cell.mcpStartupFailures.size).toBe(0);
  });
  it('synthesizes a user message and settles the turn', async () => {
    const { cell, agent } = makeCell();
    agent.prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    const result = await cell.prompt({ text: 'hello' });
    expect(result).toEqual({ success: true, data: { queued: false } });
    expect(agent.prompt).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'hello' }],
    });
    const history = cell.history();
    expect(history.active).toBeNull();
    expect(history.committed).toHaveLength(1);
    expect(history.committed[0].items[0]).toMatchObject({
      kind: 'message',
      role: 'user',
      text: 'hello',
    });
    expect(history.committed[0].outcome).toEqual({ kind: 'done', reason: 'end_turn' });
  });
  it('queues while working and drains after the active turn settles', async () => {
    const { cell, agent } = makeCell();
    let resolveFirst!: (value: { stopReason: 'end_turn' }) => void;
    agent.prompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{
            stopReason: 'end_turn';
          }>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce({ stopReason: 'end_turn' });
    const first = cell.prompt({ text: 'first' });
    const second = await cell.prompt({ text: 'second' });
    expect(second).toEqual({ success: true, data: { queued: true } });
    expect(cell.sessionState.queuedPrompts).toHaveLength(1);
    resolveFirst({ stopReason: 'end_turn' });
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(agent.prompt).toHaveBeenCalledTimes(2);
    expect(cell.sessionState.queuedPrompts).toHaveLength(0);
  });
  it('keeps prompts queued while background agents run and drains after cancel settles them', async () => {
    const { cell, agent } = makeCell();
    agent.prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    cell.push({
      kind: 'subagent',
      toolCallId: 'tool-1',
      agentId: 'agent-1',
      title: 'Background agent',
      status: 'in_progress',
      parentToolCallId: null,
      background: true,
    });
    expect(cell.sessionState.backgroundAgentCount).toBe(1);
    const queued = await cell.prompt({ text: 'queued' });
    expect(queued).toEqual({ success: true, data: { queued: true } });
    expect(agent.prompt).not.toHaveBeenCalled();
    await cell.cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(agent.cancel).toHaveBeenCalledWith({ sessionId: 'session-1' });
    expect(cell.transcript.agents).toMatchObject([{ agentId: 'agent-1', status: 'failed' }]);
    expect(cell.sessionState.backgroundAgentCount).toBe(0);
    expect(cell.sessionState.queuedPrompts).toHaveLength(0);
    expect(agent.prompt).toHaveBeenCalledWith({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'queued' }],
    });
  });
  it.each(['running', 'unknown'] as const)(
    'stops a subagent left %s when the process closes, its row and its transcript',
    (state) => {
      const { cell } = makeCell();
      cell.push({
        kind: 'subagent_session',
        sessionId: 'child-1',
        title: 'Explore',
        state: 'running',
      });
      cell.pushSubagent('child-1', {
        kind: 'message',
        role: 'assistant',
        messageId: 'm1',
        text: 'Working…',
      });
      if (state === 'unknown') cell.push({ kind: 'subagent_session', sessionId: 'child-1', state });
      expect(cell.sessionState.backgroundAgentCount).toBe(1);

      cell.processClosed(1);

      expect(cell.transcript.agents).toMatchObject([{ agentId: 'child-1', status: 'failed' }]);
      expect(cell.sessionState.backgroundAgentCount).toBe(0);
      expect(cell.history().committed.flatMap((turn) => turn.items)).toEqual([
        expect.objectContaining({
          kind: 'subagent-session',
          sessionId: 'child-1',
          state: 'idle',
          outcome: 'cancelled',
        }),
      ]);
      expect(cell.subagents.get('child-1')?.activeTurn).toBeNull();
    }
  );
  it('keeps working while a nested subagent runs and stops it with the rest', () => {
    const { cell } = makeCell();
    cell.push({ kind: 'subagent_session', sessionId: 'child-1', state: 'running' });
    cell.pushSubagent('child-1', {
      kind: 'subagent_session',
      sessionId: 'grandchild-1',
      state: 'running',
    });
    cell.push({
      kind: 'subagent_session',
      sessionId: 'child-1',
      state: 'idle',
      stopReason: 'end_turn',
    });

    expect(cell.sessionState.backgroundAgentCount).toBe(1);
    expect(cell.sessionState.canCancel).toBe(true);

    cell.processClosed(1);

    expect(cell.subagents.get('child-1')?.agents).toMatchObject([
      { agentId: 'grandchild-1', status: 'failed' },
    ]);
    expect(cell.sessionState.backgroundAgentCount).toBe(0);
  });
  it('keeps the last state of each subagent for views that outlive the cell', () => {
    const { cell } = makeCell();
    cell.push({
      kind: 'subagent_session',
      sessionId: 'child-1',
      title: 'Explore',
      state: 'running',
    });
    cell.pushSubagent('child-1', {
      kind: 'message',
      role: 'assistant',
      messageId: 'm',
      text: 'Hi',
    });

    expect(cell.subagentFinalSnapshots()).toEqual([
      expect.objectContaining({
        sessionId: 'child-1',
        row: expect.objectContaining({ state: 'unknown', title: 'Explore' }),
      }),
    ]);
  });
  it('never lets a tool event with a parent open, end, or count work, in any phase', async () => {
    const { cell, agent } = makeCell();
    const nested = (toolCallId: string): NormalizedEvent => ({
      kind: 'tool_call',
      toolCallId,
      title: 'Child call',
      toolKind: 'execute',
      status: 'pending',
      parentToolCallId: 'agent-launch',
      diffs: [],
      locations: [],
    });
    const counts = () => ({
      lifecycle: cell.sessionState.lifecycle,
      agentTurnActive: cell.sessionState.agentTurnActive,
      backgroundAgentCount: cell.sessionState.backgroundAgentCount,
      queued: cell.sessionState.queuedPrompts.length,
    });

    // Ready, no turn.
    let before = counts();
    cell.push(nested('ready-call'));
    expect(counts()).toEqual(before);
    expect(cell.history().active).toBeNull();

    // Working, then cancelling.
    const turn = deferred<{ stopReason: 'cancelled' }>();
    agent.prompt = vi.fn().mockReturnValueOnce(turn.promise);
    const sent = cell.prompt({ text: 'work' });
    await Promise.resolve();
    before = counts();
    cell.push(nested('working-call'));
    expect(counts()).toEqual(before);
    void cell.cancel();
    before = counts();
    cell.push(nested('cancelling-call'));
    expect(counts()).toEqual(before);
    turn.resolve({ stopReason: 'cancelled' });
    await sent;

    // Ready again after the turn ended.
    before = counts();
    cell.push(nested('after-call'));
    expect(counts()).toEqual(before);
    expect(cell.history().active).toBeNull();
    cell.dispose();
  });
  it('releases the queue when a background agent settles after the prompt result', async () => {
    const { cell, agent } = makeCell();
    agent.prompt = vi
      .fn()
      .mockImplementationOnce(async () => {
        cell.push({
          kind: 'subagent',
          toolCallId: 'tool-1',
          agentId: 'agent-1',
          title: 'Background agent',
          status: 'in_progress',
          parentToolCallId: null,
          background: true,
        });
        return { stopReason: 'end_turn' };
      })
      .mockResolvedValue({ stopReason: 'end_turn' });
    await cell.prompt({ text: 'launch' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cell.sessionState.backgroundAgentCount).toBe(1);
    expect(cell.sessionState.isGenerating).toBe(true);
    const queued = await cell.prompt({ text: 'queued' });
    expect(queued).toEqual({ success: true, data: { queued: true } });
    expect(agent.prompt).toHaveBeenCalledTimes(1);

    // The adapter's late settle carries only the agent id (no tool call id).
    cell.push({ kind: 'subagent_update', agentId: 'agent-1', status: 'completed' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(cell.transcript.agents).toMatchObject([{ agentId: 'agent-1', status: 'completed' }]);
    expect(cell.sessionState.backgroundAgentCount).toBe(0);
    expect(cell.sessionState.queuedPrompts).toHaveLength(0);
    expect(agent.prompt).toHaveBeenCalledTimes(2);
    expect(agent.prompt).toHaveBeenLastCalledWith({
      sessionId: 'session-1',
      prompt: [{ type: 'text', text: 'queued' }],
    });
  });
});
describe('SessionCell provider results after disposal', () => {
  it('ignores a detached prompt result after disposal without starting the queue', async () => {
    const turn = deferred<{ stopReason: 'cancelled' }>();
    const onTranscriptChanged = vi.fn();
    const { cell, agent } = makePendingCell(new FakeAcpAgent(), {
      callbacks: { onTranscriptChanged },
    });
    agent.prompt.mockReturnValueOnce(turn.promise);
    dispatchInitialPrompts(cell, ['first', 'second']);
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledOnce());
    cell.dispose();
    onTranscriptChanged.mockClear();

    turn.resolve({ stopReason: 'cancelled' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(agent.prompt).toHaveBeenCalledOnce();
    expect(onTranscriptChanged).not.toHaveBeenCalled();
  });

  it('reports a failed detached settlement once', async () => {
    const turn = deferred<{ stopReason: 'end_turn' }>();
    const observerError = new Error('projection failed');
    const onTranscriptChanged = vi.fn();
    const logger = { ...noopLogger, error: vi.fn() };
    const { cell, agent } = makePendingCell(new FakeAcpAgent(), {
      logger,
      callbacks: { onTranscriptChanged },
    });
    agent.prompt.mockReturnValueOnce(turn.promise);
    dispatchInitialPrompts(cell, ['first']);
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledOnce());
    onTranscriptChanged.mockReset().mockImplementation(() => {
      throw observerError;
    });

    turn.resolve({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalledOnce());

    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error: observerError })
    );
    expect(onTranscriptChanged).toHaveBeenCalledOnce();
    cell.dispose();
  });
});
describe('SessionCell permissions', () => {
  it('brokers permission requests through the per-cell broker', async () => {
    const { cell, agent } = makeCell();
    agent.prompt = vi.fn().mockReturnValue(new Promise(() => {}));
    void cell.prompt({ text: 'work' });
    const permission = cell.requestPermission({
      sessionId: 'session-1',
      toolCall: { toolCallId: 'tool-1', title: 'Read a file', kind: 'read' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as PermissionOptionKind }],
    });
    expect(cell.sessionState.pendingPermissions).toHaveLength(1);
    expect(cell.sessionState.pendingPermissions[0].toolCall).toMatchObject({
      kind: 'read-tool-call',
      toolCallId: 'tool-1',
    });
    const result = cell.resolvePermission(
      cell.sessionState.pendingPermissions[0].requestId,
      'allow'
    );
    expect(isOk(result)).toBe(true);
    await expect(permission).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    });
    expect(cell.sessionState.pendingPermissions).toHaveLength(0);
  });
  const ask = (toolCallId: string) => ({
    sessionId: 'session-1',
    toolCall: { toolCallId, title: 'Run a command' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as PermissionOptionKind }],
  });

  it('keeps an unprompted turn open until its permission request is answered', async () => {
    vi.useFakeTimers();
    const { cell } = makeCell();
    try {
      cell.push({ kind: 'message', role: 'assistant', messageId: null, text: 'unprompted' });
      const permission = cell.requestPermission(ask('tool-1'));
      vi.advanceTimersByTime(1000);

      expect(cell.sessionState).toMatchObject({ agentTurnActive: true, canCancel: true });
      expect(cell.history().active).not.toBeNull();
      cell.resolvePermission(cell.sessionState.pendingPermissions[0]!.requestId, 'allow');
      await expect(permission).resolves.toMatchObject({ outcome: { outcome: 'selected' } });
      vi.advanceTimersByTime(250);
      expect(cell.sessionState.agentTurnActive).toBe(false);
      expect(cell.history().active).toBeNull();
    } finally {
      cell.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps a request that a background agent without a session may have made', async () => {
    const { cell, agent } = makeCell();
    let finish!: (result: { stopReason: 'end_turn' }) => void;
    agent.prompt = vi.fn().mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const turn = cell.prompt({ text: 'work' });
    cell.push({
      kind: 'subagent',
      toolCallId: 'launch-1',
      agentId: 'agent-1',
      title: 'Background agent',
      status: 'in_progress',
      parentToolCallId: null,
      background: true,
    });
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledOnce());
    const permission = cell.requestPermission(ask('tool-1'));
    finish({ stopReason: 'end_turn' });
    await turn;
    expect(cell.sessionState.pendingPermissions).toHaveLength(1);

    cell.push({ kind: 'subagent_update', agentId: 'agent-1', status: 'completed' });
    expect(cell.sessionState.pendingPermissions).toEqual([]);
    await expect(permission).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    cell.dispose();
  });

  it('drains pending permissions on dispose', async () => {
    const { cell, agent } = makeCell();
    agent.prompt = vi.fn().mockReturnValue(new Promise(() => {}));
    void cell.prompt({ text: 'work' });
    const permission = cell.requestPermission({
      sessionId: 'session-1',
      toolCall: { toolCallId: 'tool-2', title: 'Write a file', kind: 'edit' },
      options: [
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' as PermissionOptionKind },
      ],
    });
    cell.dispose();
    await expect(permission).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
  });
});
describe('SessionCell config options', () => {
  it.each([false, true])('sets an arbitrary native boolean option to %s', async (value) => {
    const { cell, agent } = makeCell();
    const option = {
      id: 'provider-speed',
      name: 'Speed',
      type: 'boolean' as const,
      currentValue: !value,
    };
    cell.applySessionMeta({ configOptions: [option] });
    agent.setSessionConfigOption.mockResolvedValue({
      configOptions: [{ ...option, currentValue: value }],
    });

    expect(await cell.setOption(option.id, value)).toMatchObject({ success: true });
    expect(agent.setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: 'session-1',
      configId: option.id,
      type: 'boolean',
      value,
    });
    expect(cell.config.options).toEqual([{ ...option, currentValue: value }]);

    agent.setSessionConfigOption.mockClear();
    expect(await cell.setOption(option.id, 'on')).toMatchObject({
      success: false,
      error: { type: 'set_config_failed' },
    });
    expect(agent.setSessionConfigOption).not.toHaveBeenCalled();
  });

  it('distinguishes a pending config catalog from an authoritative empty catalog', () => {
    const { cell } = makePendingCell();
    expect(cell.configCatalog).toEqual({ kind: 'pending' });
    cell.applySessionReady();
    expect(cell.configCatalog).toEqual({
      kind: 'ready',
      config: {
        options: [],
      },
    });
  });
  it('sets mode through the provider config option and seeds the response', async () => {
    const { cell, agent } = makeCell();
    cell.applySessionMeta({
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'agent',
          options: [
            { value: 'agent', name: 'Agent' },
            { value: 'agent-full-access', name: 'Agent (full access)' },
          ],
        },
      ],
    });
    agent.setSessionConfigOption = vi.fn().mockResolvedValue({
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'agent-full-access',
          options: [
            { value: 'agent', name: 'Agent' },
            { value: 'agent-full-access', name: 'Agent (full access)' },
          ],
        },
      ],
    });
    const result = await cell.setOption('mode', 'agent-full-access');
    expect(isOk(result)).toBe(true);
    expect(agent.setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: 'session-1',
      configId: 'mode',
      value: 'agent-full-access',
    });
    expect(agent.setSessionMode).not.toHaveBeenCalled();
    expect(cell.config.options?.find((option) => option.category === 'mode')?.currentValue).toBe(
      'agent-full-access'
    );
  });
  it('rejects changes when the agent lacks the config setter', async () => {
    const { cell, agent } = makeCell();
    cell.applySessionMeta({
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'agent',
          options: [
            { value: 'agent', name: 'Agent' },
            { value: 'read-only', name: 'Read-only' },
          ],
        },
      ],
    });
    agent.setSessionConfigOption = undefined as unknown as typeof agent.setSessionConfigOption;
    const result = await cell.setOption('mode', 'read-only');
    expect(result).toMatchObject({ success: false, error: { type: 'set_config_failed' } });
    expect(agent.setSessionMode).not.toHaveBeenCalled();
  });
  it('sets effort using its native config option id', async () => {
    const { cell, agent } = makeCell();
    cell.applySessionMeta({
      configOptions: [
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    });
    agent.setSessionConfigOption = vi.fn().mockResolvedValue({
      configOptions: [
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    });
    const result = await cell.setOption('reasoning_effort', 'high');
    expect(isOk(result)).toBe(true);
    expect(agent.setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: 'session-1',
      configId: 'reasoning_effort',
      value: 'high',
    });
    expect(
      cell.config.options?.find((option) => option.category === 'thought_level')?.currentValue
    ).toBe('high');
  });
  it('sets collaboration mode independently from permission mode', async () => {
    const { cell, agent } = makeCell();
    cell.applySessionMeta({
      configOptions: [
        {
          id: 'mode',
          name: 'Permissions',
          category: 'mode',
          type: 'select',
          currentValue: 'agent',
          options: [{ value: 'agent', name: 'Agent' }],
        },
        {
          id: 'collaboration_mode',
          name: 'Collaboration mode',
          category: 'collaboration_mode',
          type: 'select',
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ],
    });
    agent.setSessionConfigOption = vi.fn().mockResolvedValue({
      configOptions: [
        {
          id: 'mode',
          name: 'Permissions',
          category: 'mode',
          type: 'select',
          currentValue: 'agent',
          options: [{ value: 'agent', name: 'Agent' }],
        },
        {
          id: 'collaboration_mode',
          name: 'Collaboration mode',
          category: 'collaboration_mode',
          type: 'select',
          currentValue: 'plan',
          options: [
            { value: 'default', name: 'Default' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ],
    });
    const result = await cell.setOption('collaboration_mode', 'plan');
    expect(isOk(result)).toBe(true);
    expect(agent.setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: 'session-1',
      configId: 'collaboration_mode',
      value: 'plan',
    });
    expect(
      cell.config.options?.find((option) => option.category === 'collaboration_mode')?.currentValue
    ).toBe('plan');
    expect(cell.config.options?.find((option) => option.category === 'mode')?.currentValue).toBe(
      'agent'
    );
  });
});
describe('SessionCell idle turns and queue commands', () => {
  it('amends a completed tool without starting agent activity or an idle timer', () => {
    vi.useFakeTimers();
    const { cell } = makeCell();
    try {
      cell.transcript.pushEvent(
        {
          kind: 'tool_call',
          toolCallId: 'old',
          title: 'Run',
          toolKind: 'execute',
          status: 'in_progress',
          parentToolCallId: null,
          diffs: [],
          locations: [],
        },
        0
      );
      cell.transcript.endTurn(10);
      cell.push({
        kind: 'tool_update',
        toolCallId: 'old',
        status: 'failed',
        parentToolCallId: null,
        outputText: 'late failure',
      });
      expect(cell.sessionState.agentTurnActive).toBe(false);
      expect(cell.sessionState.isGenerating).toBe(false);
      expect(cell.history().active).toBeNull();
      expect(cell.history().committed[0].items[0]).toMatchObject({
        toolCallId: 'old',
        status: 'error',
        outputText: 'late failure',
      });
      expect(cell.sessionState.transcript?.historyRevision).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cell.dispose();
      vi.useRealTimers();
    }
  });
  it('does not mistake idle plan revisions or unmatched tool updates for agent activity', () => {
    const { cell } = makeCell();
    try {
      cell.push({ kind: 'plan', entries: [] });
      cell.push({
        kind: 'tool_update',
        toolCallId: 'unknown',
        parentToolCallId: null,
        status: 'completed',
      });
      expect(cell.sessionState.agentTurnActive).toBe(false);
      expect(cell.history()).toEqual({ committed: [], active: null });
    } finally {
      cell.dispose();
    }
  });
  it('settles idle agent turns after quiesce', async () => {
    vi.useFakeTimers();
    try {
      const { cell } = makeCell();
      cell.push({
        kind: 'message',
        role: 'assistant',
        messageId: null,
        text: 'An unsolicited response',
      });
      expect(cell.sessionState.agentTurnActive).toBe(true);
      expect(cell.history().active?.initiator).toBe('agent');
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      expect(cell.sessionState.agentTurnActive).toBe(false);
      expect(cell.history().active).toBeNull();
      expect(cell.history().committed.at(-1)?.outcome).toEqual({
        kind: 'done',
        reason: 'quiesced',
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it('queues, edits, removes, and reorders queued prompts', () => {
    const { cell } = makeCell();
    // Keep the session busy so reordering an idle queue does not drain its head
    // (QueueReordered dispatches the new head when the session is idle).
    cell.push({
      kind: 'subagent',
      toolCallId: 'tool-1',
      agentId: 'agent-1',
      title: 'Background agent',
      status: 'in_progress',
      parentToolCallId: null,
      background: true,
    });
    expect(isOk(cell.queuePrompt({ text: 'a' }))).toBe(true);
    expect(isOk(cell.queuePrompt({ text: 'b' }))).toBe(true);
    const [first, second] = cell.sessionState.queuedPrompts;
    expect(isOk(cell.editQueuedPrompt(first.id, { text: 'edited' }))).toBe(true);
    expect(isOk(cell.reorderQueue([second.id, first.id]))).toBe(true);
    expect(cell.sessionState.queuedPrompts.map((prompt) => prompt.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(cell.sessionState.queuedPrompts[1].text).toBe('edited');
    expect(isOk(cell.removeQueuedPrompt(first.id))).toBe(true);
    expect(cell.sessionState.queuedPrompts.map((prompt) => prompt.id)).toEqual([second.id]);
  });

  it('clears cancelled outcome when a late launch response proves the subagent started and finishes', async () => {
    const { cell, agent } = makeCell();
    try {
      const promptDeferred = deferred<{ stopReason: 'cancelled' }>();
      agent.prompt.mockReturnValueOnce(promptDeferred.promise);

      const promptPromise = cell.prompt({ text: 'Run background agent' });
      cell.push({
        kind: 'subagent',
        operation: 'start',
        toolCallId: 'toolu_late',
        title: 'Background worker',
        status: 'in_progress',
        parentToolCallId: null,
      });

      expect(isOk(await cell.cancel())).toBe(true);
      promptDeferred.resolve({ stopReason: 'cancelled' });
      await promptPromise;

      const rowAfterStop = cell
        .history()
        .committed[0]?.items.find((item) => item.kind === 'spawn-subagent-tool-call');
      expect(rowAfterStop).toMatchObject({
        toolCallId: 'toolu_late',
        status: 'error',
        outcome: 'cancelled',
      });
      expect(cell.sessionState.backgroundAgentCount).toBe(0);

      // Late launch response proves the subagent actually started in the background.
      cell.push({
        kind: 'subagent',
        operation: 'update',
        toolCallId: 'toolu_late',
        title: 'Background worker',
        status: 'in_progress',
        parentToolCallId: null,
        background: true,
        agentId: 'child-late-1',
      });

      const rowWhenRunning = cell
        .history()
        .committed[0]?.items.find((item) => item.kind === 'spawn-subagent-tool-call');
      expect(rowWhenRunning).toMatchObject({
        toolCallId: 'toolu_late',
        status: 'running',
        background: true,
        agentId: 'child-late-1',
      });
      expect(
        rowWhenRunning && 'outcome' in rowWhenRunning ? rowWhenRunning.outcome : undefined
      ).toBeUndefined();
      expect(cell.transcript.agents).toMatchObject([
        { agentId: 'child-late-1', status: 'running', background: true },
      ]);
      expect(cell.transcript.agents[0]?.completedAt).toBeUndefined();
      expect(cell.sessionState.backgroundAgentCount).toBe(1);

      // Child finishes normally -> row must show done (Completed), not Stopped.
      cell.push({
        kind: 'subagent_session',
        sessionId: 'child-late-1',
        state: 'idle',
        stopReason: 'end_turn',
      });

      const rowWhenDone = cell
        .history()
        .committed[0]?.items.find((item) => item.kind === 'spawn-subagent-tool-call');
      expect(rowWhenDone).toMatchObject({
        toolCallId: 'toolu_late',
        status: 'done',
        agentId: 'child-late-1',
      });
      expect(
        rowWhenDone && 'outcome' in rowWhenDone ? rowWhenDone.outcome : undefined
      ).toBeUndefined();
      expect(cell.transcript.agents).toMatchObject([
        { agentId: 'child-late-1', status: 'completed' },
      ]);
      expect(cell.sessionState.backgroundAgentCount).toBe(0);
    } finally {
      cell.dispose();
    }
  });

  it('clears backgroundAgentCount when cancelling an agent-initiated turn with a launching background subagent', async () => {
    const { cell } = makeCell();
    try {
      cell.push({
        kind: 'subagent',
        operation: 'start',
        toolCallId: 'toolu_agent_turn_bg',
        title: 'Unsolicited background launch',
        status: 'pending',
        parentToolCallId: null,
        background: true,
      });
      expect(cell.sessionState.agentTurnActive).toBe(true);
      expect(cell.sessionState.backgroundAgentCount).toBe(1);

      expect(isOk(await cell.cancel())).toBe(true);
      expect(cell.sessionState.backgroundAgentCount).toBe(0);
      expect(
        cell.history().committed[0]?.items.find((item) => item.kind === 'spawn-subagent-tool-call')
      ).toMatchObject({
        toolCallId: 'toolu_agent_turn_bg',
        status: 'error',
        outcome: 'cancelled',
      });
    } finally {
      cell.dispose();
    }
  });

  it('keeps a stopped launch row Stopped when late failed updates arrive after Stop', async () => {
    const { cell, agent } = makeCell();
    try {
      const promptDeferred = deferred<{ stopReason: 'cancelled' }>();
      agent.prompt.mockReturnValueOnce(promptDeferred.promise);

      const promptPromise = cell.prompt({ text: 'Launch agent' });
      cell.push({
        kind: 'subagent',
        operation: 'start',
        toolCallId: 'toolu_late_fail',
        title: 'Worker',
        status: 'in_progress',
        parentToolCallId: null,
      });
      expect(isOk(await cell.cancel())).toBe(true);
      promptDeferred.resolve({ stopReason: 'cancelled' });
      await promptPromise;

      // Provider reports the interrupted launch as failed (both subagent and tool_update forms).
      cell.push({
        kind: 'subagent',
        operation: 'update',
        toolCallId: 'toolu_late_fail',
        title: 'Worker',
        status: 'failed',
        parentToolCallId: null,
      });
      cell.push({
        kind: 'tool_update',
        toolCallId: 'toolu_late_fail',
        parentToolCallId: null,
        status: 'failed',
      });

      expect(
        cell.history().committed[0]?.items.find((item) => item.kind === 'spawn-subagent-tool-call')
      ).toMatchObject({
        toolCallId: 'toolu_late_fail',
        status: 'error',
        outcome: 'cancelled',
      });
      expect(cell.transcript.agents).toMatchObject([
        { toolCallId: 'toolu_late_fail', status: 'failed' },
      ]);
      expect(cell.sessionState.backgroundAgentCount).toBe(0);
    } finally {
      cell.dispose();
    }
  });

  it('keeps a stopped launch row Stopped on late in_progress or duplicate start without agentId, then clears on completed', async () => {
    const { cell, agent } = makeCell();
    try {
      const promptDeferred = deferred<{ stopReason: 'cancelled' }>();
      agent.prompt.mockReturnValueOnce(promptDeferred.promise);

      const promptPromise = cell.prompt({ text: 'Launch agent' });
      cell.push({
        kind: 'subagent',
        operation: 'start',
        toolCallId: 'toolu_late_progress',
        title: 'Worker',
        status: 'pending',
        parentToolCallId: null,
        background: true,
      });
      expect(isOk(await cell.cancel())).toBe(true);
      promptDeferred.resolve({ stopReason: 'cancelled' });
      await promptPromise;

      // Late in_progress (without agentId), duplicate start, and tool_update(in_progress) must
      // NOT revive the row into an infinite spinner or bump backgroundAgentCount.
      cell.push({
        kind: 'subagent',
        operation: 'update',
        toolCallId: 'toolu_late_progress',
        title: 'Worker',
        status: 'in_progress',
        parentToolCallId: null,
        background: true,
      });
      cell.push({
        kind: 'subagent',
        operation: 'start',
        toolCallId: 'toolu_late_progress',
        title: 'Worker',
        status: 'pending',
        parentToolCallId: null,
        background: true,
      });
      cell.push({
        kind: 'tool_update',
        toolCallId: 'toolu_late_progress',
        parentToolCallId: null,
        status: 'in_progress',
      });

      expect(
        cell.history().committed[0]?.items.find((item) => item.kind === 'spawn-subagent-tool-call')
      ).toMatchObject({
        toolCallId: 'toolu_late_progress',
        status: 'error',
        outcome: 'cancelled',
      });
      expect(cell.transcript.agents).toMatchObject([
        { toolCallId: 'toolu_late_progress', status: 'failed' },
      ]);
      expect(cell.sessionState.backgroundAgentCount).toBe(0);

      // A genuine completed status still wins and clears the cancelled mark.
      cell.push({
        kind: 'tool_update',
        toolCallId: 'toolu_late_progress',
        parentToolCallId: null,
        status: 'completed',
      });
      const doneRow = cell
        .history()
        .committed[0]?.items.find((item) => item.kind === 'spawn-subagent-tool-call');
      expect(doneRow).toMatchObject({
        toolCallId: 'toolu_late_progress',
        status: 'done',
      });
      expect(doneRow && 'outcome' in doneRow ? doneRow.outcome : undefined).toBeUndefined();
    } finally {
      cell.dispose();
    }
  });
});

describe('SessionCell replay batching and hasHistory', () => {
  it('suppresses per-event transcript and subagent notifications during replay and flushes at endReplay', () => {
    const onTranscriptChanged = vi.fn();
    const onSubagentTranscriptChanged = vi.fn();
    const { cell } = makePendingCell(new FakeAcpAgent(), {
      callbacks: { onTranscriptChanged, onSubagentTranscriptChanged },
    });
    try {
      expect(cell.hasHistory()).toBe(false);
      cell.beginReplay();
      onTranscriptChanged.mockClear();
      onSubagentTranscriptChanged.mockClear();

      cell.push({ kind: 'message', role: 'user', messageId: 'u1', text: 'hi' });
      cell.push({ kind: 'message', role: 'assistant', messageId: 'a1', text: 'hel' });
      cell.push({ kind: 'message', role: 'assistant', messageId: 'a1', text: 'lo' });
      cell.push({
        kind: 'subagent_session',
        sessionId: 'child-1',
        title: 'Worker',
        state: 'running',
      });

      expect(cell.hasHistory()).toBe(true);
      expect(onTranscriptChanged).not.toHaveBeenCalled();
      expect(onSubagentTranscriptChanged).not.toHaveBeenCalled();

      cell.endReplay();

      expect(onTranscriptChanged).toHaveBeenCalledOnce();
      expect(cell.hasHistory()).toBe(true);
      expect(cell.history().committed).toHaveLength(1);
    } finally {
      cell.dispose();
    }
  });
});
