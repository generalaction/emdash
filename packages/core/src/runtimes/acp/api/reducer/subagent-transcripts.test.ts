import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { decodeSessionUpdate } from './decode';
import type { NormalizedEvent } from './normalized-event';
import { AcpTranscriptParser } from './parser';
import {
  SUBAGENT_CHILD_LIMIT,
  SUBAGENT_TOOL_LIMIT,
  SUBAGENT_TURN_LIMIT,
  SubagentTranscripts,
} from './subagent-transcripts';

const decode = (update: Record<string, unknown>) =>
  decodeSessionUpdate(update as unknown as SessionUpdate);

const announce = (sessionId: string, state?: Record<string, unknown>, extra = {}) =>
  decode({ sessionUpdate: 'subagent_update', sessionId, ...(state ? { state } : {}), ...extra });

const task = (child: string, parent: string, text: string) =>
  decode({
    sessionUpdate: 'session_message',
    messageId: `msg-${text}`,
    senderSessionId: parent,
    recipientSessionId: child,
    content: [{ type: 'text', text }],
  });

const tool = (toolCallId: string, parentToolCallId: string | null): NormalizedEvent => ({
  kind: 'tool_call',
  toolCallId,
  title: 'Run',
  toolKind: 'execute',
  status: 'pending',
  parentToolCallId,
  diffs: [],
  locations: [],
});

describe('decoding ACP subagent updates', () => {
  it('decodes an announcement with its display metadata and state', () => {
    expect(
      announce(
        'child',
        { state: 'idle', stopReason: 'end_turn' },
        { title: 'Explore', description: 'Read' }
      )
    ).toEqual({
      kind: 'subagent_session',
      sessionId: 'child',
      title: 'Explore',
      description: 'Read',
      state: 'idle',
      stopReason: 'end_turn',
    });
  });

  it('keeps omitted fields omitted and null fields null', () => {
    expect(announce('child', undefined, { title: null })).toEqual({
      kind: 'subagent_session',
      sessionId: 'child',
      title: null,
    });
    expect(decode({ sessionUpdate: 'subagent_update', sessionId: 'child', state: null })).toEqual({
      kind: 'subagent_session',
      sessionId: 'child',
      state: null,
    });
  });

  it('treats a state it does not know as unknown', () => {
    expect(announce('child', { state: 'paused' })).toMatchObject({ state: 'unknown' });
  });

  it('ignores an announcement without a session id and a message without text', () => {
    expect(announce('')).toEqual({ kind: 'ignored' });
    expect(decode({ sessionUpdate: 'session_message', messageId: 'm', content: [] })).toEqual({
      kind: 'ignored',
    });
  });
});

describe('the subagent row in the parent transcript', () => {
  it('announces once and follows the child through its runs', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv' });
    parser.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'go' } }, 0);
    parser.pushEvent(announce('child', { state: 'running' }, { title: 'Explore' }), 1);
    parser.pushEvent(announce('child', { state: 'idle', stopReason: 'end_turn' }), 5);

    const row = () => parser.activeTurn?.items.find((item) => item.kind === 'subagent-session');
    expect(row()).toMatchObject({
      sessionId: 'child',
      title: 'Explore',
      state: 'idle',
      outcome: 'completed',
      startedAt: 1,
      endedAt: 5,
    });

    // A later run counts its time from its own start, and later running updates keep it.
    parser.pushEvent(announce('child', { state: 'running' }), 60);
    parser.pushEvent(announce('child', { state: 'running' }), 61);
    expect(row()).toMatchObject({ state: 'running', startedAt: 60 });
    expect(row()).not.toHaveProperty('outcome');
    expect(row()).not.toHaveProperty('endedAt');
    expect(
      parser.activeTurn?.items.filter((item) => item.kind === 'subagent-session')
    ).toHaveLength(1);
  });

  it('shows the time of a live run of a child first seen in a replay', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv' });
    parser.beginReplay(0);
    parser.pushEvent(announce('child', { state: 'running' }), 1);
    parser.pushEvent(announce('child', { state: 'idle', stopReason: 'end_turn' }), 2);
    parser.endReplay(3);
    const row = () =>
      parser.history
        .concat(parser.activeTurn ? [parser.activeTurn] : [])
        .flatMap((turn) => turn.items)
        .find((item) => item.kind === 'subagent-session');
    expect(row()).toMatchObject({ replayed: true });

    parser.pushEvent(announce('child', { state: 'running' }), 50);
    expect(row()).toMatchObject({ state: 'running', startedAt: 50 });
    expect(row()).not.toHaveProperty('replayed');
  });

  it('keeps the last outcome through a later unknown state', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv' });
    parser.pushEvent(announce('child', { state: 'idle', stopReason: 'cancelled' }), 1);
    parser.pushEvent(announce('child', { state: 'unknown' }), 2);
    expect(parser.history.flatMap((turn) => turn.items)).toEqual([
      expect.objectContaining({ state: 'unknown', outcome: 'cancelled' }),
    ]);
  });

  it('counts a running child as a running background agent', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv' });
    parser.pushEvent(announce('child', { state: 'running' }), 1);
    expect(parser.agents).toEqual([
      expect.objectContaining({ agentId: 'child', background: true, status: 'running' }),
    ]);
    parser.pushEvent(announce('child', { state: 'idle', stopReason: 'end_turn' }), 2);
    expect(parser.agents[0]?.status).toBe('completed');
  });
});

describe('SubagentTranscripts', () => {
  it('folds a child session into its own transcript', () => {
    const changed = vi.fn();
    const subagents = new SubagentTranscripts('conv', changed);

    subagents.push('child', task('child', 'root', 'Read the parser'), 1);
    subagents.push('child', tool('t1', 'launch-call-in-parent'), 2);
    subagents.push(
      'child',
      decode({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'reply',
        content: { type: 'text', text: 'Done.' },
      }),
      3
    );
    subagents.settle(announce('child', { state: 'idle', stopReason: 'end_turn' }) as never, 4);

    const parser = subagents.get('child');
    expect(parser?.activeTurn).toBeNull();
    expect(parser?.history).toHaveLength(1);
    expect(parser?.history[0]?.initiator).toBe('user');
    expect(parser?.history[0]?.items).toEqual([
      expect.objectContaining({ kind: 'message', role: 'user', text: 'Read the parser' }),
      // The launching call lives in the parent; here the child's call is top level.
      expect.objectContaining({ kind: 'execute-tool-call', toolCallId: 't1' }),
      expect.objectContaining({ kind: 'message', role: 'assistant', text: 'Done.' }),
    ]);
    expect(changed).toHaveBeenCalledWith('child');
  });

  it('keeps nesting under the child own calls', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.push('child', tool('outer', null), 1);
    subagents.push('child', tool('inner', 'outer'), 2);
    const items = subagents.get('child')?.activeTurn?.items ?? [];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ toolCallId: 'outer', children: [{ toolCallId: 'inner' }] });
  });

  it('shows the child report to its parent as a reply', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.push(
      'child',
      decode({
        sessionUpdate: 'session_message',
        messageId: 'report',
        senderSessionId: 'child',
        recipientSessionId: 'root',
        content: [{ type: 'text', text: 'Report' }],
      }),
      1
    );
    expect(subagents.get('child')?.activeTurn?.items).toEqual([
      expect.objectContaining({ kind: 'message', role: 'assistant', text: 'Report' }),
    ]);
  });

  it('announces and settles nested children inside a child', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.push('child', task('child', 'root', 'Split the work'), 1);
    subagents.push('child', announce('grandchild', { state: 'running' }, { title: 'Part' }), 2);
    subagents.push('grandchild', task('grandchild', 'child', 'Part one'), 3);
    subagents.push('child', announce('grandchild', { state: 'idle', stopReason: 'end_turn' }), 4);

    expect(subagents.get('child')?.activeTurn?.items).toContainEqual(
      expect.objectContaining({ kind: 'subagent-session', sessionId: 'grandchild', title: 'Part' })
    );
    expect(subagents.get('grandchild')?.activeTurn).toBeNull();
    expect(subagents.get('grandchild')?.history).toHaveLength(1);
    expect(subagents.sessionIds()).toEqual(['child', 'grandchild']);
  });

  it('folds nested children seen in a replay as replayed', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.beginReplay();
    subagents.push('child', announce('grandchild', { state: 'running' }), 1);
    subagents.push('child', announce('grandchild', { state: 'idle', stopReason: 'end_turn' }), 2);
    subagents.endReplay(3);

    expect(subagents.get('child')?.history.flatMap((turn) => turn.items)).toContainEqual(
      expect.objectContaining({ sessionId: 'grandchild', replayed: true })
    );
  });

  it('forgets every child on clear', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.push('child', tool('t1', null), 1);
    subagents.clear();
    expect(subagents.get('child')).toBeUndefined();
  });

  it('evicts the oldest settled child first beyond the child cap', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    // Start child-0 and child-1, then settle child-1 first so child-1 is oldest settled.
    subagents.push('child-0', task('child-0', 'root', 'work 0'), 1);
    subagents.push('child-1', task('child-1', 'root', 'work 1'), 2);
    subagents.settle(announce('child-1', { state: 'idle', stopReason: 'end_turn' }) as never, 3);
    subagents.settle(announce('child-0', { state: 'idle', stopReason: 'end_turn' }) as never, 4);

    for (let i = 2; i < SUBAGENT_CHILD_LIMIT; i++) {
      subagents.push(`child-${i}`, task(`child-${i}`, 'root', `work ${i}`), i + 5);
      subagents.settle(
        announce(`child-${i}`, { state: 'idle', stopReason: 'end_turn' }) as never,
        i + 6
      );
    }

    subagents.push('child-extra', task('child-extra', 'root', 'extra'), 1000);

    expect(subagents.sessionIds()).toHaveLength(SUBAGENT_CHILD_LIMIT);
    expect(subagents.get('child-1')).toBeUndefined();
    expect(subagents.get('child-0')).toBeDefined();
    expect(subagents.get('child-extra')).toBeDefined();
  });

  it('never drops running children or a parent with a running nested child', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    // Parent child-0 announces a running nested grandchild and then settles itself.
    subagents.push('child-0', task('child-0', 'root', 'delegate'), 1);
    subagents.push('child-0', announce('grandchild', { state: 'running' }, { title: 'Sub' }), 2);
    subagents.settle(announce('child-0', { state: 'idle', stopReason: 'end_turn' }) as never, 3);

    // Fill with running children beyond the cap.
    for (let i = 1; i <= SUBAGENT_CHILD_LIMIT; i++) {
      subagents.push(`run-${i}`, task(`run-${i}`, 'root', `run ${i}`), i + 10);
    }

    expect(subagents.sessionIds()).toHaveLength(SUBAGENT_CHILD_LIMIT + 1);
    expect(subagents.get('child-0')).toBeDefined();
    expect(subagents.runningNestedCount()).toBe(1);

    // Once grandchild finishes, child-0 is settled and gets evicted when the next child settles.
    subagents.push(
      'child-0',
      announce('grandchild', { state: 'idle', stopReason: 'end_turn' }),
      2000
    );
    subagents.settle(announce('run-1', { state: 'idle', stopReason: 'end_turn' }) as never, 2001);
    expect(subagents.sessionIds()).toHaveLength(SUBAGENT_CHILD_LIMIT);
    expect(subagents.get('child-0')).toBeUndefined();
    expect(subagents.get('run-1')).toBeDefined();
  });

  it('caps committed turns per child while keeping active turn and unique turn seqs', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    const totalTurns = SUBAGENT_TURN_LIMIT + 5;
    for (let i = 0; i < totalTurns; i++) {
      subagents.push('child', task('child', 'root', `turn-${i}`), i * 10 + 1);
      subagents.push('child', tool(`tool-${i}`, null), i * 10 + 2);
      subagents.settle(
        announce('child', { state: 'idle', stopReason: 'end_turn' }) as never,
        i * 10 + 3
      );
    }
    // Open an active turn on top of the capped history.
    subagents.push('child', task('child', 'root', 'active-turn'), 9999);

    const parser = subagents.get('child')!;
    expect(parser.history).toHaveLength(SUBAGENT_TURN_LIMIT);
    expect(parser.history[0]?.seq).toBe(5);
    expect(parser.history.at(-1)?.seq).toBe(totalTurns - 1);
    expect(parser.activeTurn?.seq).toBe(totalTurns);
    expect(new Set(parser.history.map((turn) => turn.id)).size).toBe(SUBAGENT_TURN_LIMIT);

    // Late update for a tool call from an evicted turn must not throw.
    expect(() =>
      subagents.push(
        'child',
        { kind: 'tool_update', toolCallId: 'tool-0', parentToolCallId: null, status: 'completed' },
        10000
      )
    ).not.toThrow();
    subagents.push('child', tool('late-descendant', 'tool-0'), 10001);
    expect(parser.activeTurn?.items).toEqual([
      expect.objectContaining({ kind: 'message', text: 'active-turn' }),
    ]);
  });

  it('ignores a late tool update even after its id ages out of the trim index', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.push('child', task('child', 'root', 'first'));
    for (let i = 0; i <= SUBAGENT_TOOL_LIMIT; i++) {
      subagents.push('child', tool(`tool-${i}`, null));
    }
    for (let i = 0; i <= SUBAGENT_TURN_LIMIT; i++) {
      subagents.push('child', task('child', 'root', `turn-${i}`));
    }
    const parser = subagents.get('child')!;
    const active = parser.activeTurn;
    subagents.push('child', {
      kind: 'tool_update',
      toolCallId: 'tool-0',
      parentToolCallId: null,
      status: 'completed',
    });
    expect(parser.activeTurn).toBe(active);

    subagents.push('child', {
      kind: 'tool_update',
      toolCallId: 'new-tool',
      parentToolCallId: null,
      status: 'completed',
    });
    expect(parser.activeTurn).toBe(active);
    subagents.push('child', tool('new-tool', null));
    expect(parser.activeTurn?.items).toContainEqual(
      expect.objectContaining({ toolCallId: 'new-tool', status: 'done' })
    );
  });

  it('keeps ancestors of a running descendant after the announcing turn is trimmed', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    // a launches b, b launches c; a and b go idle while c keeps running.
    subagents.push('a', task('a', 'root', 'delegate'), 1);
    subagents.push('a', announce('b', { state: 'running' }, { title: 'B' }), 2);
    subagents.push('b', task('b', 'a', 'mid'), 3);
    subagents.push('b', announce('c', { state: 'running' }, { title: 'C' }), 4);
    subagents.push('c', task('c', 'b', 'leaf work'), 5);
    subagents.push('a', announce('b', { state: 'idle', stopReason: 'end_turn' }), 6);
    subagents.settle(announce('a', { state: 'idle', stopReason: 'end_turn' }) as never, 7);

    // Push a past the turn cap so the turn announcing b is trimmed away.
    for (let i = 0; i < SUBAGENT_TURN_LIMIT + 2; i++) {
      subagents.push('a', task('a', 'root', `later-${i}`), 100 + i * 10);
      subagents.settle(
        announce('a', { state: 'idle', stopReason: 'end_turn' }) as never,
        100 + i * 10 + 1
      );
    }

    // Fill past the child cap; the chain c -> b -> a must survive eviction.
    for (let i = 0; i < SUBAGENT_CHILD_LIMIT; i++) {
      subagents.push(`filler-${i}`, task(`filler-${i}`, 'root', 'work'), 2000 + i * 10);
      subagents.settle(
        announce(`filler-${i}`, { state: 'idle', stopReason: 'end_turn' }) as never,
        2000 + i * 10 + 1
      );
    }

    expect(subagents.get('a')).toBeDefined();
    expect(subagents.get('b')).toBeDefined();
    expect(subagents.get('c')).toBeDefined();
  });

  it('protects a reported-running child with no active turn', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.settle({ kind: 'subagent_session', sessionId: 'streaming', state: 'running' }, 1);
    subagents.push('streaming', { kind: 'title', title: 'Starting' }, 2);
    for (let i = 0; i < SUBAGENT_CHILD_LIMIT; i++) {
      subagents.push(`settled-${i}`, task(`settled-${i}`, 'root', 'work'), 3);
      subagents.settle({ kind: 'subagent_session', sessionId: `settled-${i}`, state: 'idle' }, 4);
    }
    expect(subagents.get('streaming')?.title).toBe('Starting');
    expect(subagents.sessionIds()).toHaveLength(SUBAGENT_CHILD_LIMIT);
  });

  it('does not resurrect an evicted transcript until a new run is announced', () => {
    const changed = vi.fn();
    const subagents = new SubagentTranscripts('conv', changed);
    for (let i = 0; i <= SUBAGENT_CHILD_LIMIT; i++) {
      subagents.push(`child-${i}`, task(`child-${i}`, 'root', 'work'), 1);
      subagents.settle({ kind: 'subagent_session', sessionId: `child-${i}`, state: 'idle' }, 2);
    }
    expect(changed.mock.calls.filter(([id]) => id === 'child-0')).toHaveLength(3);
    subagents.settle({ kind: 'subagent_session', sessionId: 'child-0', state: 'idle' }, 3);
    subagents.push('child-0', { kind: 'title', title: 'Late' }, 4);
    expect(subagents.get('child-0')).toBeUndefined();
    expect(subagents.get('child-1')).toBeDefined();

    subagents.settle({ kind: 'subagent_session', sessionId: 'child-0', state: 'running' }, 5);
    subagents.push('child-0', task('child-0', 'root', 'new run'), 6);
    expect(subagents.get('child-0')?.activeTurn).not.toBeNull();
  });

  it('does not move a settled transcript to the back on a duplicate idle report', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    for (let i = 0; i < SUBAGENT_CHILD_LIMIT; i++) {
      subagents.push(`child-${i}`, task(`child-${i}`, 'root', 'work'), 1);
      subagents.settle({ kind: 'subagent_session', sessionId: `child-${i}`, state: 'idle' }, 2);
    }
    subagents.settle({ kind: 'subagent_session', sessionId: 'child-0', state: 'idle' }, 3);
    subagents.push('extra', task('extra', 'root', 'work'), 4);
    expect(subagents.get('child-0')).toBeUndefined();
    expect(subagents.get('child-1')).toBeDefined();
  });

  it('keeps a live nested run counted when its original turn is trimmed and prunes settled agent state', () => {
    const parent = new AcpTranscriptParser({ conversationId: 'conv' });
    const subagents = new SubagentTranscripts('conv', () => {});
    for (let i = 0; i <= SUBAGENT_TURN_LIMIT; i++) {
      subagents.push('child', task('child', 'root', `turn-${i}`), i * 4);
      subagents.push('child', announce(`settled-${i}`, { state: 'idle' }), i * 4 + 1);
      if (i === 0) subagents.push('child', announce('live', { state: 'running' }), 2);
      subagents.settle({ kind: 'subagent_session', sessionId: 'child', state: 'idle' }, i * 4 + 3);
    }
    expect(subagents.row(parent, 'settled-0')).toBeNull();
    expect(subagents.get('child')?.agents.some(({ agentId }) => agentId === 'settled-0')).toBe(
      false
    );
    const lookup = vi.spyOn(subagents.get('child')!, 'subagentRow');
    expect(subagents.runningNestedCount()).toBe(1);
    expect(lookup).not.toHaveBeenCalled();

    subagents.push('child', announce('live', { state: 'idle' }), 1000);
    expect(subagents.runningNestedCount()).toBe(0);
    expect(subagents.row(parent, 'live')).toBeNull();

    subagents.push('child', { kind: 'subagent_update', agentId: 'settled-0', status: 'pending' });
    expect(subagents.get('child')?.agents.some(({ agentId }) => agentId === 'settled-0')).toBe(
      false
    );
  });

  it('releases an agent when its launch tool settles after its turn was pruned', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    const launch = {
      kind: 'subagent',
      toolCallId: 'launch',
      parentToolCallId: null,
      agentId: 'tool-agent',
      status: 'in_progress',
      title: 'Delegate',
    } as const;
    subagents.push('child', launch);
    for (let i = 0; i <= SUBAGENT_TURN_LIMIT; i++) {
      subagents.push('child', task('child', 'root', `turn-${i}`));
    }
    const parser = subagents.get('child')!;
    expect(parser.agents).toMatchObject([{ agentId: 'tool-agent', status: 'running' }]);
    subagents.push('child', { ...launch, status: 'completed', operation: 'update' });
    expect(parser.agents).toEqual([]);
  });

  it('caps tracked tool call ids per child', () => {
    const subagents = new SubagentTranscripts('conv', () => {});
    for (let i = 0; i <= SUBAGENT_TOOL_LIMIT; i++) {
      subagents.push('child', tool(`t-${i}`, null), i + 1);
    }
    // t-0 was evicted from the tools set, so a child call naming t-0 as parent is stripped to top level.
    subagents.push('child', tool('after-evict', 't-0'), SUBAGENT_TOOL_LIMIT + 10);
    // t-2 is still tracked (t-1 was evicted by after-evict), so a child call naming t-2 nests under it.
    subagents.push('child', tool('still-nested', 't-2'), SUBAGENT_TOOL_LIMIT + 11);

    const group = subagents.get('child')?.activeTurn?.items[0];
    expect(group).toMatchObject({ kind: 'tool-group' });
    const topLevel = group && 'children' in group ? (group.children ?? []) : [];
    expect(topLevel).toContainEqual(expect.objectContaining({ toolCallId: 'after-evict' }));
    expect(topLevel).toContainEqual(
      expect.objectContaining({
        toolCallId: 't-2',
        children: [expect.objectContaining({ toolCallId: 'still-nested' })],
      })
    );
  });

  it('looks up direct and nested subagent rows by id without scanning unrelated transcripts', () => {
    const parent = new AcpTranscriptParser({ conversationId: 'conv' });
    parent.pushEvent(announce('child-a', { state: 'running' }, { title: 'Alpha' }), 1);

    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.push('child-a', task('child-a', 'root', 'work'), 2);
    subagents.push('child-b', task('child-b', 'root', 'work'), 3);
    subagents.push('child-b', announce('grandchild-b', { state: 'running' }, { title: 'Beta' }), 4);

    const spyA = vi.spyOn(subagents.get('child-a')!, 'subagentRow');
    const spyB = vi.spyOn(subagents.get('child-b')!, 'subagentRow');

    expect(subagents.row(parent, 'child-a')).toMatchObject({
      sessionId: 'child-a',
      title: 'Alpha',
    });
    expect(spyA).not.toHaveBeenCalled();
    expect(spyB).not.toHaveBeenCalled();

    expect(subagents.row(parent, 'grandchild-b')).toMatchObject({
      sessionId: 'grandchild-b',
      title: 'Beta',
    });
    expect(spyA).not.toHaveBeenCalled();
    expect(spyB).toHaveBeenCalledTimes(1);

    expect(subagents.row(parent, 'missing')).toBeNull();
    expect(spyA).not.toHaveBeenCalled();
    expect(spyB).toHaveBeenCalledTimes(1);
  });
});
