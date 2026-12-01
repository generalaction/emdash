import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { decodeSessionUpdate } from './decode';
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
});

describe('SubagentTranscripts child cap', () => {
  const settleChild = (subagents: SubagentTranscripts, id: string, parent: string, at: number) => {
    subagents.push(id, task(id, parent, `work ${id}`), at);
    subagents.settle(announce(id, { state: 'idle', stopReason: 'end_turn' }) as never, at + 1);
  };

  it('evicts the oldest settled child first beyond the cap', () => {
    const subagents = new SubagentTranscripts('conv', () => {}, 3);
    settleChild(subagents, 'c0', 'root', 1);
    settleChild(subagents, 'c1', 'root', 10);
    settleChild(subagents, 'c2', 'root', 20);
    settleChild(subagents, 'c3', 'root', 30);

    expect(subagents.sessionIds()).toEqual(['c1', 'c2', 'c3']);
  });

  it('never drops a running child or an ancestor of a held descendant', () => {
    const subagents = new SubagentTranscripts('conv', () => {}, 3);
    subagents.push('a', task('a', 'root', 'delegate'), 1);
    subagents.push('a', announce('b', { state: 'running' }, { title: 'B' }), 2);
    subagents.push('b', task('b', 'a', 'mid'), 3);
    subagents.push('b', announce('c', { state: 'running' }, { title: 'C' }), 4);
    subagents.push('c', task('c', 'b', 'leaf'), 5);
    subagents.push('a', announce('b', { state: 'idle', stopReason: 'end_turn' }), 6);
    subagents.settle(announce('a', { state: 'idle', stopReason: 'end_turn' }) as never, 7);

    for (let i = 0; i < 5; i++) settleChild(subagents, `filler-${i}`, 'root', 10 + i * 10);

    expect(subagents.get('a')).toBeDefined();
    expect(subagents.get('b')).toBeDefined();
    expect(subagents.get('c')).toBeDefined();
    expect(subagents.runningNestedCount()).toBeGreaterThan(0);
  });

  it('gives a dropped child a fresh transcript when it resumes', () => {
    const subagents = new SubagentTranscripts('conv', () => {}, 2);
    settleChild(subagents, 'x', 'root', 1);
    settleChild(subagents, 'y', 'root', 10);
    settleChild(subagents, 'z', 'root', 20);
    expect(subagents.get('x')).toBeUndefined();

    subagents.push('x', task('x', 'root', 'again'), 100);
    const parser = subagents.get('x')!;
    expect(parser.history).toHaveLength(0);
    expect(parser.activeTurn?.items).toContainEqual(
      expect.objectContaining({ kind: 'message', text: 'again' })
    );
  });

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
  });
});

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
    chance: (p: number) => next() < p,
  };
}

describe('SubagentTranscripts under seeded random interleavings', () => {
  it('holds its invariants at a small child limit', () => {
    const IDS = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'] as const;
    for (let seed = 1; seed <= 200; seed++) {
      const random = rng(seed);
      const capped = new SubagentTranscripts('conv', () => {}, 3);
      const uncapped = new SubagentTranscripts('conv', () => {}, 10_000);
      const cappedParent = new AcpTranscriptParser({ conversationId: 'conv' });
      const uncappedParent = new AcpTranscriptParser({ conversationId: 'conv' });
      const parents = new Map<string, string>([['c0', 'root']]);
      const ops: Array<(s: SubagentTranscripts, parent: AcpTranscriptParser) => void> = [];
      let at = 0;
      const announceTo = (
        s: SubagentTranscripts,
        parent: AcpTranscriptParser,
        from: string,
        child: string,
        state: 'running' | 'idle',
        at: number
      ) => {
        const event = announce(child, { state, stopReason: 'end_turn' });
        if (from === 'root') {
          parent.pushEvent(event, at);
          s.settle(event as never, at);
        } else {
          s.push(from, event, at);
        }
      };
      for (let step = 0; step < 120; step++) {
        at += 10;
        const when = at;
        const kind = random.int(5);
        if (kind === 0) {
          // Launch (or resume) a child under a known parent.
          const child = random.pick(IDS);
          const from = parents.get(child) ?? 'root';
          ops.push((s, parent) => announceTo(s, parent, from, child, 'running', when));
          if (!parents.has(child))
            parents.set(child, random.pick(['root', ...IDS.filter((id) => id !== child)]));
        } else if (kind === 1) {
          // Nested launch: a child is announced by its one recorded parent.
          const child = random.pick(IDS);
          if (!parents.has(child)) {
            parents.set(child, random.pick(IDS.filter((id) => id !== child)));
          }
          const from = parents.get(child)!;
          if (from === 'root') {
            ops.push((s, parent) => announceTo(s, parent, 'root', child, 'running', when));
          } else {
            ops.push((s) => s.push(from, announce(child, { state: 'running' }), when));
          }
        } else if (kind === 2) {
          const id = random.pick(IDS);
          ops.push((s) => s.push(id, task(id, parents.get(id) ?? 'root', `work ${when}`), when));
        } else if (kind === 3) {
          const id = random.pick(IDS);
          const from = parents.get(id) ?? 'root';
          ops.push((s, parent) => announceTo(s, parent, from, id, 'idle', when));
        } else {
          // Late tool update for a possibly-dropped child.
          const id = random.pick(IDS);
          ops.push((s) =>
            s.push(
              id,
              {
                kind: 'tool_update',
                toolCallId: `late-${when}`,
                parentToolCallId: null,
                status: 'completed',
              },
              when
            )
          );
        }
      }
      const settleAll = (s: SubagentTranscripts, parent: AcpTranscriptParser) => {
        for (const id of IDS) announceTo(s, parent, parents.get(id) ?? 'root', id, 'idle', 99_999);
      };

      try {
        for (const op of ops) {
          op(capped, cappedParent);
          op(uncapped, uncappedParent);
          expect(capped.sessionIds().length).toBeLessThanOrEqual(
            3 + capped.runningNestedCount() + IDS.length
          );
        }
        // Rows for held children agree with the uncapped run on identity and
        // outcome (a dropped owner's recreated row restarts its timestamps).
        for (const id of capped.sessionIds()) {
          // The conversation's own rows (top-level children) are never capped,
          // so they must match the uncapped run exactly; a nested row lives in
          // its owner's transcript, which may itself have been dropped.
          if ((parents.get(id) ?? 'root') === 'root') {
            expect(capped.row(cappedParent, id)).toEqual(uncapped.row(uncappedParent, id));
          }
        }
        settleAll(capped, cappedParent);
        settleAll(uncapped, uncappedParent);
        expect(capped.runningNestedCount()).toBe(0);
        expect(uncapped.runningNestedCount()).toBe(0);

        // Live and replayed state agree for what is held.
        const replayed = new SubagentTranscripts('conv', () => {}, 3);
        const replayParent = new AcpTranscriptParser({ conversationId: 'conv' });
        replayed.beginReplay();
        for (const op of ops) op(replayed, replayParent);
        replayed.endReplay(99_998);
        settleAll(replayed, replayParent);
        expect(replayed.runningNestedCount()).toBe(0);
        for (const id of replayed.sessionIds()) {
          if (capped.get(id) && (parents.get(id) ?? 'root') === 'root') {
            expect(replayed.row(replayParent, id)).toEqual(capped.row(cappedParent, id));
          }
        }
      } catch (error) {
        throw new Error(
          `seed ${seed} failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error }
        );
      }
    }
  });
});
