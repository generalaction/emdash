import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { TranscriptItem, TranscriptSubagent } from '../models/turns';
import { decodeSessionUpdate } from './decode';
import { isToolEvent } from './event-routing';
import type { NormalizedEvent } from './normalized-event';
import { AcpTranscriptParser } from './parser';
import { SubagentTranscripts } from './subagent-transcripts';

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

const tool = (
  toolCallId: string,
  parentToolCallId: string | null
): Extract<NormalizedEvent, { kind: 'tool_call' }> => ({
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
});

describe('SubagentTranscripts row lookup', () => {
  it('finds a nested row by id through the announcing child', () => {
    const parent = new AcpTranscriptParser({ conversationId: 'conv' });
    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.push('child', announce('grandchild', { state: 'running' }, { title: 'Part' }), 1);

    expect(subagents.row(parent, 'grandchild')).toMatchObject({
      sessionId: 'grandchild',
      title: 'Part',
      state: 'running',
    });
    expect(subagents.row(parent, 'missing')).toBeNull();

    subagents.push('child', announce('grandchild', { state: 'idle', stopReason: 'end_turn' }), 2);
    expect(subagents.row(parent, 'grandchild')).toMatchObject({ state: 'idle' });
  });
  it('reparents a child after clear() and after beginReplay() on the same instance', () => {
    const parent = new AcpTranscriptParser({ conversationId: 'conv' });
    const subagents = new SubagentTranscripts('conv', () => {});
    subagents.push('c0', announce('kid', { state: 'running' }, { title: 'Kid' }), 1);
    expect(subagents.row(parent, 'kid')).toMatchObject({ sessionId: 'kid' });

    subagents.clear();
    subagents.push('c1', announce('kid', { state: 'running' }, { title: 'Kid' }), 2);
    expect(subagents.row(parent, 'kid')).toMatchObject({ sessionId: 'kid', title: 'Kid' });

    subagents.beginReplay();
    subagents.push('c2', announce('kid', { state: 'running' }, { title: 'Kid2' }), 3);
    subagents.endReplay(4);
    expect(subagents.row(parent, 'kid')).toMatchObject({ sessionId: 'kid', title: 'Kid2' });
  });
});

describe('subagent transcript retention', () => {
  const status = (sessionId: string, state: 'running' | 'idle') =>
    ({ kind: 'subagent_session', sessionId, state }) as const;

  it('evicts by settlement order and leaves active children available', () => {
    const onChanged = vi.fn();
    const transcripts = new SubagentTranscripts('conv', onChanged, { childLimit: 2 });
    transcripts.push('first-to-start', task('first-to-start', 'root', 'first'));
    transcripts.push('first-to-finish', task('first-to-finish', 'root', 'second'));
    transcripts.settle(status('first-to-finish', 'idle'));
    transcripts.settle(status('first-to-start', 'idle'));
    transcripts.push('active', task('active', 'root', 'live'));
    expect(transcripts.sessionIds()).toEqual(['first-to-start', 'active']);
    expect(onChanged).toHaveBeenLastCalledWith('first-to-finish');
    expect(transcripts.get('active')?.activeTurn?.items[0]).toMatchObject({ text: 'live' });

    // Late title, usage and completion events can arrive without another run.
    transcripts.push('first-to-finish', { kind: 'title', title: 'finished' });
    transcripts.push('first-to-finish', {
      kind: 'tool_update',
      toolCallId: 'old',
      parentToolCallId: null,
    });
    expect(transcripts.sessionIds()).toEqual(['first-to-start', 'active']);
  });

  it('unpins a settled owner when a nested child without a transcript goes idle', () => {
    const transcripts = new SubagentTranscripts('conv', () => {}, { childLimit: 1 });
    transcripts.push('owner', {
      kind: 'subagent',
      toolCallId: 'foreground',
      title: 'Agent',
      status: 'in_progress',
      parentToolCallId: null,
    });
    transcripts.push('owner', status('nested', 'running'));
    transcripts.settle(status('owner', 'idle'));
    transcripts.push('other', task('other', 'root', 'live'));
    expect(transcripts.sessionIds()).toEqual(['owner', 'other']);
    expect(transcripts.get('nested')).toBeUndefined();
    expect(transcripts.runningNestedCount()).toBe(1);

    transcripts.push('owner', status('nested', 'idle'));
    expect(transcripts.sessionIds()).toEqual(['other']);
    expect(transcripts.runningNestedCount()).toBe(0);
  });

  it('keeps a nested launch tool until its child settles through a task notification', () => {
    const transcripts = new SubagentTranscripts('conv', () => {}, {
      childLimit: 1,
      historyLimits: { turns: 1, items: 2, tools: 2 },
      routeFor: (id) =>
        id === 'nested' ? { parentSessionId: 'owner', active: true, runEnded: false } : undefined,
    });
    transcripts.push('owner', {
      kind: 'subagent',
      toolCallId: 'launch',
      agentId: 'nested',
      title: 'Agent',
      status: 'in_progress',
      parentToolCallId: null,
    });
    transcripts.push('owner', status('nested', 'running'));
    transcripts.settle(status('owner', 'idle'));
    transcripts.push('owner', task('owner', 'root', 'next turn'));
    transcripts.settle(status('owner', 'idle'));
    transcripts.push('other', task('other', 'root', 'other agent'));

    expect(transcripts.get('owner')?.knowsTool('launch')).toBe(true);
    expect(transcripts.get('owner')?.subagentRow('nested')).toBeNull();
    expect(transcripts.runningNestedCount()).toBe(0);
    transcripts.push('owner', {
      kind: 'subagent_update',
      agentId: 'nested',
      status: 'completed',
    });
    expect(transcripts.sessionIds()).toEqual(['other']);
  });

  it('settles omitted and null replay states and keeps a still-open unknown state', () => {
    const root = new AcpTranscriptParser({ conversationId: 'conv' });
    const transcripts = new SubagentTranscripts('conv', () => {}, { root, childLimit: 1 });
    root.beginReplay();
    transcripts.beginReplay();
    for (const id of ['omitted', 'null', 'unknown']) {
      root.pushEvent({
        kind: 'subagent_session',
        sessionId: id,
        state: id === 'null' ? null : undefined,
      });
      transcripts.push(id, task(id, 'root', id));
    }
    root.pushEvent({ kind: 'subagent_session', sessionId: 'unknown', state: 'unknown' });
    root.endReplay();
    transcripts.endReplay();

    expect(transcripts.sessionIds()).toEqual(['unknown']);
    expect(transcripts.row(root, 'omitted')).toMatchObject({ state: 'idle' });
    expect(transcripts.row(root, 'null')).toMatchObject({ state: 'idle' });
    expect(transcripts.row(root, 'unknown')).toMatchObject({ state: 'unknown' });
  });

  it('keeps turn identities and the row of a still-running nested child', () => {
    const transcripts = new SubagentTranscripts('conv', () => {}, {
      historyLimits: { turns: 2, items: 12, tools: 4 },
    });
    for (let i = 0; i < 7; i++) {
      transcripts.push('owner', task('owner', 'root', `turn ${i}`));
      if (i === 0) transcripts.push('owner', status('nested', 'running'));
      transcripts.settle(status('owner', 'idle'));
    }
    const owner = transcripts.get('owner')!;
    expect(owner.history.map((turn) => turn.seq)).toEqual([0, 6]);
    expect(owner.history[0]?.items).toEqual([
      expect.objectContaining({ sessionId: 'nested', state: 'running' }),
    ]);
    expect(transcripts.runningNestedCount()).toBe(1);

    transcripts.push('owner', status('nested', 'idle'));
    transcripts.push('owner', task('owner', 'root', 'next'));
    expect(owner.activeTurn?.seq).toBe(7);
    expect(owner.activeTurn?.id).toBe('conv:subagent:owner:turn:7');
    transcripts.settle(status('owner', 'idle'));
    expect(owner.history.map((turn) => turn.seq)).toEqual([6, 7]);
    expect(transcripts.runningNestedCount()).toBe(0);
  });

  it('bounds settled tools in one long turn and preserves an open nested tool', () => {
    const transcripts = new SubagentTranscripts('conv', () => {}, {
      historyLimits: { turns: 4, items: 5, tools: 3 },
    });
    transcripts.push('child', tool('outer', null));
    transcripts.push('child', tool('inner', 'outer'));
    const complete = (id: string) => ({
      ...tool(id, null),
      kind: 'tool_call' as const,
      status: 'completed' as const,
    });
    for (let i = 0; i < 10; i++) transcripts.push('child', complete(`settled-${i}`));
    const parser = transcripts.get('child')!;
    expect(parser.knowsTool('outer')).toBe(true);
    expect(parser.knowsTool('inner')).toBe(true);
    expect(parser.knowsTool('settled-0')).toBe(false);
    expect(parser.knowsTool('settled-9')).toBe(true);
    const items = () =>
      parser.activeTurn?.items.flatMap<TranscriptItem>((item) =>
        item.kind === 'tool-group' ? item.children : [item]
      );
    expect(items()).toContainEqual(
      expect.objectContaining({
        toolCallId: 'outer',
        children: [expect.objectContaining({ toolCallId: 'inner' })],
      })
    );
    transcripts.push('child', {
      kind: 'tool_update',
      toolCallId: 'settled-8',
      parentToolCallId: null,
    });
    expect(parser.knowsTool('settled-8')).toBe(false);
    transcripts.push('child', {
      kind: 'tool_update',
      toolCallId: 'inner',
      parentToolCallId: 'outer',
      status: 'completed',
    });
    expect(items()).toContainEqual(
      expect.objectContaining({
        toolCallId: 'outer',
        children: [expect.objectContaining({ toolCallId: 'inner', status: 'done' })],
      })
    );
    transcripts.settle(status('child', 'idle'));
    expect(
      ['outer', 'inner', ...Array.from({ length: 10 }, (_, i) => `settled-${i}`)].filter((id) =>
        parser.knowsTool(id)
      ).length
    ).toBeLessThanOrEqual(3);
  });

  it('keeps a large streaming reply and discards its payload after settlement', () => {
    const transcripts = new SubagentTranscripts('conv', () => {}, {
      historyLimits: { turns: 4, items: 20, tools: 10, characters: 500 },
    });
    const text = 'report '.repeat(200);
    transcripts.push('child', {
      kind: 'message',
      role: 'assistant',
      messageId: 'reply',
      text,
    });
    expect(transcripts.get('child')?.activeTurn?.items[0]).toMatchObject({ text });
    transcripts.settle(status('child', 'idle'));
    expect(transcripts.get('child')?.history[0]).toMatchObject({ seq: 0, items: [] });
  });
});

// --- Reference implementation: SubagentTranscripts exactly as on main (scan lookup) ---

interface ReferenceTranscript {
  readonly parser: AcpTranscriptParser;
  /** Tool calls the child reported itself; any other parent belongs to another session. */
  readonly tools: Set<string>;
}

/**
 * The transcripts of a conversation's subagents (ACP child sessions), one per child
 * session id, including nested children. Each is folded by the same reducer as the
 * conversation's own transcript.
 */
class ReferenceTranscripts {
  private readonly children = new Map<string, ReferenceTranscript>();
  /** While the conversation replays, so is every child, nested ones too. */
  private replaying = false;

  constructor(
    private readonly conversationId: string,
    private readonly onChanged: (sessionId: string) => void
  ) {}

  get(sessionId: string): AcpTranscriptParser | undefined {
    return this.children.get(sessionId)?.parser;
  }

  sessionIds(): string[] {
    return [...this.children.keys()];
  }

  /** The row of subagent `sessionId` in `parent` or in one of these transcripts (nested). */
  row(parent: AcpTranscriptParser, sessionId: string): TranscriptSubagent | null {
    for (const parser of [parent, ...[...this.children.values()].map((child) => child.parser)]) {
      const row = referenceRowIn(parser, sessionId);
      if (row) return row;
    }
    return null;
  }

  /**
   * How many subagents the children started (nested child sessions) are still running.
   * Other agents a child reports only as tool calls are its own work, not this conversation's.
   */
  runningNestedCount(): number {
    let count = 0;
    for (const { parser } of this.children.values()) {
      count += parser.agents.filter(
        (agent) => agent.status === 'running' && referenceRowIn(parser, agent.agentId) !== null
      ).length;
    }
    return count;
  }

  /** Folds one update the child sent on its own session. */
  push(sessionId: string, event: NormalizedEvent, at = Date.now()): void {
    if (event.kind === 'ignored' || event.kind === 'mcp_startup_failure') return;
    const child = this.child(sessionId, at);
    // A child's call can name the parent's launching call as its parent; that call is
    // not part of the child's transcript.
    const own =
      isToolEvent(event) &&
      event.parentToolCallId !== null &&
      !child.tools.has(event.parentToolCallId)
        ? { ...event, parentToolCallId: null }
        : event;
    child.parser.pushEvent(own, at);
    if (isToolEvent(own)) child.tools.add(own.toolCallId);
    this.onChanged(sessionId);
    if (event.kind === 'subagent_session') {
      // A nested child's row changed.
      this.onChanged(event.sessionId);
      this.settle(event, at);
    }
  }

  /**
   * Applies a parent's report on a child: a child that went idle ended its run, so its
   * open turn is committed.
   */
  settle(event: Extract<NormalizedEvent, { kind: 'subagent_session' }>, at = Date.now()): void {
    if (event.state !== 'idle') return;
    const child = this.children.get(event.sessionId);
    if (!child?.parser.activeTurn) return;
    child.parser.endTurn(at);
    this.onChanged(event.sessionId);
  }

  clear(): void {
    this.children.clear();
  }

  /** The conversation replays: every child reports again and is folded as replayed. */
  beginReplay(): void {
    this.children.clear();
    this.replaying = true;
  }

  endReplay(at = Date.now()): void {
    this.replaying = false;
    for (const { parser } of this.children.values()) parser.endReplay(at);
  }

  private child(sessionId: string, at: number): ReferenceTranscript {
    let child = this.children.get(sessionId);
    if (!child) {
      child = {
        parser: new AcpTranscriptParser({
          conversationId: `${this.conversationId}:subagent:${sessionId}`,
          sessionId,
        }),
        tools: new Set(),
      };
      if (this.replaying) child.parser.beginReplay(at);
      this.children.set(sessionId, child);
    }
    return child;
  }
}

function referenceRowIn(parser: AcpTranscriptParser, sessionId: string): TranscriptSubagent | null {
  const turns = parser.activeTurn ? [...parser.history, parser.activeTurn] : parser.history;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const row = turns[i]?.items.find(
      (item): item is TranscriptSubagent =>
        item.kind === 'subagent-session' && item.sessionId === sessionId
    );
    if (row) return row;
  }
  return null;
}

/** Seeded PRNG (mulberry32): each seed replays the same interleaving. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

describe('SubagentTranscripts differential vs main reference', () => {
  it('row() and runningNestedCount() match the reference at every step', () => {
    const IDS = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'] as const;
    for (let seed = 1; seed <= 120; seed++) {
      try {
        const random = rng(seed);
        const actual = new SubagentTranscripts('conv', () => {});
        const reference = new ReferenceTranscripts('conv', () => {});
        const actualParent = new AcpTranscriptParser({ conversationId: 'conv' });
        const referenceParent = new AcpTranscriptParser({ conversationId: 'conv' });
        const parents = new Map<string, string>([['c0', 'root']]);
        let at = 0;
        const announceTo = (
          s: SubagentTranscripts | ReferenceTranscripts,
          parent: AcpTranscriptParser,
          from: string,
          child: string,
          state: 'running' | 'idle',
          when: number,
          extra: Record<string, unknown> = {}
        ) => {
          const event = announce(child, { state, stopReason: 'end_turn' }, extra);
          if (from === 'root') {
            parent.pushEvent(event, when);
            s.settle(event as never, when);
          } else {
            s.push(from, event, when);
          }
        };
        const check = () => {
          expect(actual.runningNestedCount()).toBe(reference.runningNestedCount());
          expect(actual.sessionIds().sort()).toEqual(reference.sessionIds().sort());
          for (const id of IDS) {
            expect(actual.row(actualParent, id)).toEqual(reference.row(referenceParent, id));
          }
        };
        const ops: Array<
          (s: SubagentTranscripts | ReferenceTranscripts, parent: AcpTranscriptParser) => void
        > = [];
        for (let step = 0; step < 120; step++) {
          at += 10;
          const when = at;
          const kind = random.int(6);
          const child = random.pick(IDS);
          let op: (typeof ops)[number];
          if (kind === 0) {
            const from = parents.get(child) ?? 'root';
            op = (s, parent) => announceTo(s, parent, from, child, 'running', when);
          } else if (kind === 1) {
            if (!parents.has(child)) {
              parents.set(child, random.pick(IDS.filter((id) => id !== child)));
            }
            const from = parents.get(child)!;
            op =
              from === 'root'
                ? (s, parent) => announceTo(s, parent, from, child, 'running', when)
                : (s) => s.push(from, announce(child, { state: 'running' }), when);
          } else if (kind === 2) {
            const event: NormalizedEvent =
              random.int(2) === 0
                ? task(child, parents.get(child) ?? 'root', `work ${when}`)
                : {
                    kind: 'subagent',
                    toolCallId: `agent-${when}`,
                    title: 'Agent',
                    status: 'pending',
                    parentToolCallId: null,
                    agentId: random.pick(IDS),
                  };
            op = (s) => s.push(child, event, when);
            if (event.kind === 'subagent' && event.agentId && !parents.has(event.agentId)) {
              parents.set(event.agentId, child);
            }
          } else if (kind === 3) {
            const from = parents.get(child) ?? 'root';
            op = (s, parent) => announceTo(s, parent, from, child, 'idle', when);
          } else if (kind === 4) {
            // Late metadata patch for an announced child.
            const from = parents.get(child) ?? 'root';
            const event = announce(child, undefined, { title: `renamed ${when}` });
            op =
              from === 'root'
                ? (s, parent) => {
                    parent.pushEvent(event, when);
                    s.settle(event as never, when);
                  }
                : (s) => s.push(from, event, when);
          } else {
            op = (s) =>
              s.push(
                child,
                {
                  kind: 'tool_update',
                  toolCallId: `late-${when}`,
                  parentToolCallId: null,
                  status: 'completed',
                },
                when
              );
          }
          ops.push(op);
          op(actual, actualParent);
          op(reference, referenceParent);
          check();
        }
        // Replay of the same stream on a fresh instance agrees with live.
        const replayed = new SubagentTranscripts('conv', () => {});
        const replayParent = new AcpTranscriptParser({ conversationId: 'conv' });
        replayed.beginReplay();
        for (const op of ops) op(replayed, replayParent);
        replayed.endReplay(99_998);
        for (const id of IDS) {
          announceTo(replayed, replayParent, parents.get(id) ?? 'root', id, 'idle', 99_999);
          announceTo(actual, actualParent, parents.get(id) ?? 'root', id, 'idle', 99_999);
          announceTo(reference, referenceParent, parents.get(id) ?? 'root', id, 'idle', 99_999);
        }
        expect(replayed.runningNestedCount()).toBe(0);
        for (const id of replayed.sessionIds()) {
          if (actual.get(id) && (parents.get(id) ?? 'root') === 'root') {
            // Replayed rows carry the replayed marker; identity/state must agree.
            const summarize = (row: ReturnType<SubagentTranscripts['row']>) =>
              row && { sessionId: row.sessionId, state: row.state, outcome: row.outcome };
            expect(summarize(replayed.row(replayParent, id))).toEqual(
              summarize(actual.row(actualParent, id))
            );
          }
        }
        expect(actual.runningNestedCount()).toBe(0);
        expect(reference.runningNestedCount()).toBe(0);
        check();
      } catch (error) {
        throw new Error(
          `seed ${seed} failed: ${error instanceof Error ? error.message : String(error)}`,
          {
            cause: error,
          }
        );
      }
    }
  }, 60_000);

  it('retains running background tools and their parent rows in committed turns until they finish', () => {
    const transcripts = new SubagentTranscripts('conv', () => {}, {
      childLimit: 4,
      historyLimits: { turns: 1, items: 2, tools: 2 },
    });

    // Turn 1: launch a background Agent tool with a nested running tool, then settle the foreground turn.
    transcripts.push(
      'child',
      {
        kind: 'subagent',
        toolCallId: 'bg-agent',
        title: 'Background Agent',
        status: 'in_progress',
        parentToolCallId: null,
        background: true,
      },
      1
    );
    transcripts.push('child', tool('nested-tool', 'bg-agent'), 2);
    transcripts.settle({ kind: 'subagent_session', sessionId: 'child', state: 'idle' }, 3);

    // Turns 2 & 3: push enough completed turns/tools to exceed the 1-turn / 2-item / 2-tool cap.
    for (let i = 0; i < 3; i += 1) {
      transcripts.push('child', tool(`done-${i}`, null), 10 + i * 3);
      transcripts.push(
        'child',
        {
          kind: 'tool_update',
          toolCallId: `done-${i}`,
          parentToolCallId: null,
          status: 'completed',
        },
        11 + i * 3
      );
      transcripts.settle(
        { kind: 'subagent_session', sessionId: 'child', state: 'idle' },
        12 + i * 3
      );
    }

    // Both the background Agent and its nested running tool must still be present and updatable.
    const findItem = (
      items: readonly TranscriptItem[],
      id: string
    ): (TranscriptItem & { status?: string }) | undefined => {
      for (const item of items) {
        if ('toolCallId' in item && item.toolCallId === id) {
          return item as TranscriptItem & { status?: string };
        }
        if ('children' in item && item.children?.length) {
          const hit = findItem(item.children, id);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    const allCommittedBefore = transcripts.get('child')!.history.flatMap((t) => t.items);
    expect(findItem(allCommittedBefore, 'bg-agent')?.status).toBe('running');
    expect(findItem(allCommittedBefore, 'nested-tool')?.status).toBe('running');

    // Completing both tools updates them in place and makes the old turn eligible for eviction.
    transcripts.push(
      'child',
      {
        kind: 'tool_update',
        toolCallId: 'nested-tool',
        parentToolCallId: 'bg-agent',
        status: 'completed',
      },
      50
    );
    transcripts.push(
      'child',
      { kind: 'tool_update', toolCallId: 'bg-agent', parentToolCallId: null, status: 'completed' },
      51
    );
    const afterComplete = transcripts.get('child')!.history.flatMap((t) => t.items);
    expect(findItem(afterComplete, 'bg-agent')).toBeUndefined();
    expect(findItem(afterComplete, 'nested-tool')).toBeUndefined();
  });
});
