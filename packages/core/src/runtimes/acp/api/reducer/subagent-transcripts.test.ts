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
