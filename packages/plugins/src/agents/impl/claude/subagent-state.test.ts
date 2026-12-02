import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { AcpTranscriptParser, type NormalizedEvent } from '@emdash/core/runtimes/acp/api';
import { describe, expect, it } from 'vitest';
import { enrichClaudeUpdate, forgetAgentTitles } from './acp-transform';

// Shapes captured from @agentclientprotocol/claude-agent-acp 0.93.0 with the client
// declaring `subagents: {}`, recorded from a live session.
const TASK = 'ad6928e57ae47435f';
const TOOL = 'toolu_01GBu74tMTBiZVN5oeang7Fp';

function subagentUpdate(
  state: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
  sessionId = TASK
): SessionUpdate {
  return {
    sessionUpdate: 'subagent_update',
    sessionId,
    ...(state ? { state } : {}),
    ...extra,
  } as SessionUpdate;
}

function launch(toolCallId = TOOL, agentId = TASK): SessionUpdate[] {
  return [
    {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'Task',
      status: 'pending',
      kind: 'think',
      _meta: { claudeCode: { toolName: 'Agent' } },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      _meta: {
        claudeCode: {
          toolName: 'Agent',
          toolResponse: {
            isAsync: true,
            status: 'async_launched',
            agentId,
            description: 'Run timed tail command',
            outputFile: `/tmp/tasks/${agentId}.output`,
          },
        },
      },
    } as SessionUpdate,
  ];
}

const ignored: NormalizedEvent = { kind: 'ignored' };
const deps = { conversationId: 'live-settle', enrich: enrichClaudeUpdate };

describe('Claude subagent_update through the baseline decoder', () => {
  it.each([
    [{ state: 'idle', stopReason: 'end_turn' }, 'completed'],
    [{ state: 'idle', stopReason: 'cancelled' }, 'failed'],
    [{ state: 'idle', stopReason: 'refusal' }, 'failed'],
    [{ state: 'idle', stopReason: 'max_tokens' }, 'failed'],
    [{ state: 'idle', stopReason: 'max_turn_requests' }, 'failed'],
    [
      { state: 'idle', stopReason: 'error', error: { code: -32603, message: 'Agent crashed' } },
      'failed',
    ],
    [{ state: 'idle', stopReason: 'error', error: null }, 'failed'],
    [{ state: 'idle', stopReason: 'paused_for_review', detail: 'custom' }, 'failed'],
    [{ state: 'idle', stopReason: null }, 'failed'],
    [{ state: 'idle', stopReason: 7 }, 'failed'],
    [{ state: 'idle', stopReason: 'end_turn', usage: { totalTokens: 10 } }, 'completed'],
    [{ state: 'idle' }, 'failed'],
  ] as const)('settles %j as %s', (state, status) => {
    const parser = new AcpTranscriptParser(deps);
    parser.push(subagentUpdate({ state: 'running' }), 0);
    parser.push(subagentUpdate(state), 1);
    expect(parser.agents).toEqual([expect.objectContaining({ agentId: TASK, status })]);
  });

  it.each([
    [{ state: 'running' }],
    [{ state: 'requires_action' }],
    [{ state: 'unknown' }],
    [{ state: 'paused' }],
  ])('keeps the agent running for %j', (state) => {
    const parser = new AcpTranscriptParser(deps);
    parser.push(subagentUpdate({ state: 'running' }), 0);
    parser.push(subagentUpdate(state), 1);
    expect(parser.agents).toEqual([expect.objectContaining({ agentId: TASK, status: 'running' })]);
  });

  it('is not rewritten by the Claude hook', () => {
    const update = subagentUpdate({ state: 'idle', stopReason: 'end_turn' });
    expect(enrichClaudeUpdate(ignored, update)).toBe(ignored);
  });

  it('announces the child with its title and description', () => {
    const parser = new AcpTranscriptParser(deps);
    parser.push(
      subagentUpdate(undefined, {
        title: 'general-purpose',
        description: 'Run timed tail command',
        capabilities: { cancel: {} },
      }),
      0
    );
    expect(parser.history.flatMap((turn) => turn.items)).toEqual([
      expect.objectContaining({
        kind: 'subagent-session',
        sessionId: TASK,
        title: 'general-purpose',
        description: 'Run timed tail command',
        state: 'running',
      }),
    ]);
  });

  it('ignores an update without a session id', () => {
    const parser = new AcpTranscriptParser(deps);
    parser.push(subagentUpdate({ state: 'idle', stopReason: 'end_turn' }, {}, ''), 0);
    expect(parser.agents).toEqual([]);
    expect(parser.history).toEqual([]);
  });
});

describe('Claude Agent row titles', () => {
  // Adapter 0.93 sends the description once; later updates and the completion omit it.
  const id = 'toolu_title_fixture_1';
  const meta = { claudeCode: { toolName: 'Agent' } };
  const updates: SessionUpdate[] = [
    {
      sessionUpdate: 'tool_call',
      toolCallId: id,
      title: 'Task',
      status: 'pending',
      kind: 'think',
      rawInput: {},
      _meta: meta,
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      title: 'Run timed tail command',
      rawInput: { description: 'Run timed tail command' },
      _meta: meta,
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId: id,
      rawInput: { description: 'Run timed tail command', prompt: 'p' },
      _meta: meta,
    },
    { sessionUpdate: 'tool_call_update', toolCallId: id, _meta: meta },
    { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', _meta: meta },
  ] as SessionUpdate[];

  it('keeps the task description through updates that omit it', () => {
    const parser = new AcpTranscriptParser(deps);
    const titles: string[] = [];
    updates.forEach((update, i) => {
      parser.push(update, i);
      const row = parser.activeTurn?.items.find((item) => item.kind === 'spawn-subagent-tool-call');
      if (row) titles.push(row.title);
    });

    expect(titles).toEqual([
      'Task',
      'Run timed tail command',
      'Run timed tail command',
      'Run timed tail command',
      'Run timed tail command',
    ]);
  });

  it('falls back to "Agent" when no description was ever seen', () => {
    const update = enrichClaudeUpdate(
      {
        kind: 'tool_update',
        toolCallId: 'toolu_never_described',
        title: null,
        status: 'completed',
        parentToolCallId: null,
        diffs: [],
        locations: [],
      } as unknown as NormalizedEvent,
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'toolu_never_described',
        status: 'completed',
        _meta: meta,
      } as SessionUpdate
    );
    expect(update).toMatchObject({ kind: 'subagent', title: 'Agent' });
  });

  it('keeps titles apart for the same tool call id in two sessions', () => {
    const agentUpdate = (scope: string, title: string | null) =>
      enrichClaudeUpdate(
        {
          kind: 'tool_update',
          toolCallId: 'toolu_reused',
          title,
          status: 'in_progress',
          parentToolCallId: null,
          diffs: [],
          locations: [],
        } as unknown as NormalizedEvent,
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'toolu_reused',
          ...(title ? { title } : {}),
          _meta: meta,
        } as SessionUpdate,
        { scope }
      );

    agentUpdate('session-a', 'Summarize the logs');

    expect(agentUpdate('session-b', null)).toMatchObject({ title: 'Agent' });
    expect(agentUpdate('session-a', null)).toMatchObject({ title: 'Summarize the logs' });
  });

  it('forgets the titles of a session that was torn down, and only those', () => {
    const agentUpdate = (scope: string, toolCallId: string, title: string | null) =>
      enrichClaudeUpdate(
        {
          kind: 'tool_update',
          toolCallId,
          title,
          status: 'in_progress',
          parentToolCallId: null,
          diffs: [],
          locations: [],
        } as unknown as NormalizedEvent,
        {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          ...(title ? { title } : {}),
          _meta: meta,
        } as SessionUpdate,
        { scope }
      );
    agentUpdate('closed-session', 'toolu_forget', 'Old task');
    agentUpdate('open-session', 'toolu_keep', 'Live task');

    forgetAgentTitles('closed-session');

    expect(agentUpdate('closed-session', 'toolu_forget', null)).toMatchObject({ title: 'Agent' });
    expect(agentUpdate('open-session', 'toolu_keep', null)).toMatchObject({ title: 'Live task' });
  });

  it('drops the oldest remembered title past 512 calls', () => {
    const agentUpdate = (toolCallId: string, title: string | null) =>
      enrichClaudeUpdate(
        {
          kind: 'tool_update',
          toolCallId,
          title,
          status: 'in_progress',
          parentToolCallId: null,
          diffs: [],
          locations: [],
        } as unknown as NormalizedEvent,
        {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          ...(title ? { title } : {}),
          _meta: meta,
        } as SessionUpdate
      );
    const untitled = (toolCallId: string) => agentUpdate(toolCallId, null);
    const titled = (toolCallId: string) => agentUpdate(toolCallId, `Describe ${toolCallId}`);

    const fill = (prefix: string, count: number) => {
      for (let i = 0; i < count; i++) titled(`toolu_${prefix}_${i}`);
    };

    titled('toolu_evict_stale');
    titled('toolu_evict_refreshed');
    fill('a', 300);
    titled('toolu_evict_refreshed');
    fill('b', 300);

    // 601 newer titles pushed the stale one out; the refreshed one has 300 newer.
    expect(untitled('toolu_evict_stale')).toMatchObject({ title: 'Agent' });
    expect(untitled('toolu_evict_refreshed')).toMatchObject({
      title: 'Describe toolu_evict_refreshed',
    });
    // A dropped call still shows a title its update names.
    expect(titled('toolu_evict_stale')).toMatchObject({ title: 'Describe toolu_evict_stale' });
  });
});

describe('Claude background agents settle live from subagent_update', () => {
  it('settles a launched background agent after the prompt ended', () => {
    const parser = new AcpTranscriptParser(deps);
    launch().forEach((update, i) => parser.push(update, i));
    parser.push(
      subagentUpdate({ state: 'running' }, { title: 'general-purpose', capabilities: {} }),
      2
    );
    parser.endTurn(3);
    expect(parser.agents).toEqual([
      expect.objectContaining({ agentId: TASK, background: true, status: 'running' }),
    ]);

    parser.push(subagentUpdate({ state: 'idle', stopReason: 'end_turn' }), 10);

    expect(parser.agents).toEqual([
      expect.objectContaining({ agentId: TASK, toolCallId: TOOL, status: 'completed' }),
    ]);
    expect(parser.history.flatMap((turn) => turn.items)).toEqual([
      expect.objectContaining({ kind: 'spawn-subagent-tool-call', status: 'done' }),
    ]);
    expect(parser.activeTurn).toBeNull();
  });

  it('keeps a background agent running through a live unknown state', () => {
    const parser = new AcpTranscriptParser(deps);
    launch().forEach((update, i) => parser.push(update, i));
    parser.push(subagentUpdate({ state: 'running' }), 2);
    parser.endTurn(3);

    parser.push(subagentUpdate({ state: 'unknown' }), 4);

    expect(parser.agents).toEqual([
      expect.objectContaining({ agentId: TASK, background: true, status: 'running' }),
    ]);
    parser.push(subagentUpdate({ state: 'idle', stopReason: 'end_turn' }), 5);
    expect(parser.agents[0]?.status).toBe('completed');
  });

  it('marks a cancelled background agent failed', () => {
    const parser = new AcpTranscriptParser(deps);
    launch().forEach((update, i) => parser.push(update, i));
    parser.endTurn(2);

    parser.push(subagentUpdate({ state: 'idle', stopReason: 'cancelled' }), 5);

    expect(parser.agents[0]?.status).toBe('failed');
    expect(parser.history.flatMap((turn) => turn.items)).toEqual([
      expect.objectContaining({ kind: 'spawn-subagent-tool-call', status: 'error' }),
    ]);
  });

  it('settles two agents that finish close together independently', () => {
    const parser = new AcpTranscriptParser(deps);
    [
      ...launch('toolu_one', 'a4d6d98f3f842bbad'),
      ...launch('toolu_two', 'af7a2cc54b6fecd5f'),
    ].forEach((update, i) => parser.push(update, i));
    parser.endTurn(4);
    const running = () =>
      parser.agents.filter((agent) => agent.background && agent.status === 'running').length;
    expect(running()).toBe(2);

    parser.push(
      subagentUpdate({ state: 'idle', stopReason: 'end_turn' }, {}, 'a4d6d98f3f842bbad'),
      5
    );
    expect(running()).toBe(1);
    parser.push(
      subagentUpdate({ state: 'idle', stopReason: 'end_turn' }, {}, 'af7a2cc54b6fecd5f'),
      6
    );
    expect(running()).toBe(0);
    expect(parser.agents.map((agent) => agent.status)).toEqual(['completed', 'completed']);
  });

  it('runs a reused child again and adds no rows on repeats', () => {
    const parser = new AcpTranscriptParser(deps);
    launch().forEach((update, i) => parser.push(update, i));
    parser.endTurn(2);
    parser.push(subagentUpdate({ state: 'idle', stopReason: 'end_turn' }), 3);

    parser.push(subagentUpdate({ state: 'running' }), 4);
    expect(parser.agents[0]?.status).toBe('running');
    parser.push(subagentUpdate({ state: 'idle', stopReason: 'end_turn' }), 5);

    expect(parser.agents).toHaveLength(1);
    expect(parser.agents[0]?.status).toBe('completed');
    expect(parser.history.flatMap((turn) => turn.items)).toHaveLength(1);
  });

  it('agrees with the replayed task envelope for the same agent', () => {
    const live = new AcpTranscriptParser(deps);
    launch().forEach((update, i) => live.push(update, i));
    live.endTurn(2);
    live.push(subagentUpdate({ state: 'idle', stopReason: 'end_turn' }), 3);

    const envelope: SessionUpdate = {
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'text',
        text:
          `<task-notification><task-id>${TASK}</task-id><tool-use-id>${TOOL}</tool-use-id>` +
          '<status>completed</status><summary>Agent finished</summary></task-notification>',
      },
    };
    const replay = AcpTranscriptParser.replay([...launch(), envelope], deps);

    expect(replay.agents.map((agent) => agent.status)).toEqual(
      live.agents.map((agent) => agent.status)
    );
    const statuses = (items: { kind: string }[]) =>
      items.map((item) => ('status' in item ? item.status : undefined));
    expect(statuses(replay.committed.flatMap((turn) => turn.items))).toEqual(
      statuses(live.history.flatMap((turn) => turn.items))
    );
  });

  it('fails an agent the adapter reports idle without a stop reason after a reload', () => {
    // Captured on session/load after the adapter restarted mid-run:
    // `running`, then `idle` with no stop reason for the child that died with the old process.
    const replay = AcpTranscriptParser.replay(
      [
        ...launch(),
        subagentUpdate({ state: 'running' }, { title: 'general-purpose' }),
        subagentUpdate({ state: 'idle' }),
      ],
      deps
    );

    expect(replay.agents).toEqual([expect.objectContaining({ agentId: TASK, status: 'failed' })]);
  });
});
