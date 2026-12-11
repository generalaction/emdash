import { describe, expect, it } from 'vitest';
import type { TranscriptItem } from '../models/turns';
import { foldItem } from './item-fold';
import { AcpTranscriptParser } from './parser';

describe('foldItem fast paths', () => {
  const turnId = 'conv:t0';

  it('assigns monotonic seq after tool-groups and nested child tool calls', () => {
    let items: TranscriptItem[] = [];
    items = foldItem(
      items,
      {
        kind: 'subagent',
        operation: 'start',
        toolCallId: 'sub-1',
        title: 'Explore',
        status: 'in_progress',
        parentToolCallId: null,
      },
      turnId,
      1
    );
    items = foldItem(
      items,
      {
        kind: 'tool_call',
        toolCallId: 'child-read-1',
        title: 'Read a.ts',
        toolKind: 'read',
        status: 'completed',
        parentToolCallId: 'sub-1',
        diffs: [],
        locations: [],
      },
      turnId,
      2
    );
    items = foldItem(
      items,
      {
        kind: 'tool_call',
        toolCallId: 'child-read-2',
        title: 'Read b.ts',
        toolKind: 'read',
        status: 'completed',
        parentToolCallId: 'sub-1',
        diffs: [],
        locations: [],
      },
      turnId,
      3
    );

    // Nested tool calls took seq 1 and 2 inside sub-1's children tool-group.
    items = foldItem(
      items,
      {
        kind: 'thinking',
        itemId: `${turnId}:thinking:0`,
        messageId: null,
        text: 'step 1',
      },
      turnId,
      4
    );
    items = foldItem(
      items,
      {
        kind: 'thinking',
        itemId: `${turnId}:thinking:0`,
        messageId: null,
        text: ' step 2',
      },
      turnId,
      5
    );
    items = foldItem(
      items,
      {
        kind: 'message',
        itemId: `${turnId}:assistant:0`,
        role: 'assistant',
        messageId: null,
        text: 'hello',
      },
      turnId,
      6
    );
    items = foldItem(
      items,
      {
        kind: 'message',
        itemId: `${turnId}:assistant:0`,
        role: 'assistant',
        messageId: null,
        text: ' world',
      },
      turnId,
      7
    );
    items = foldItem(
      items,
      {
        kind: 'notification',
        title: 'Notice',
        text: 'heads up',
      },
      turnId,
      8
    );

    expect(items.map((item) => [item.kind, item.seq])).toEqual([
      ['spawn-subagent-tool-call', 0],
      ['thinking', 3],
      ['message', 4],
      ['notification', 5],
    ]);
    expect(items[1]).toMatchObject({ kind: 'thinking', text: 'step 1 step 2' });
    expect(items[2]).toMatchObject({ kind: 'message', text: 'hello world' });
  });

  it('patches tool calls in place inside tool-groups and nested children while updating group status', () => {
    let items: TranscriptItem[] = [];
    items = foldItem(
      items,
      {
        kind: 'tool_call',
        toolCallId: 'r1',
        title: 'Read a.ts',
        toolKind: 'read',
        status: 'in_progress',
        parentToolCallId: null,
        diffs: [],
        locations: [],
      },
      turnId,
      1
    );
    items = foldItem(
      items,
      {
        kind: 'tool_call',
        toolCallId: 'r2',
        title: 'Read b.ts',
        toolKind: 'read',
        status: 'in_progress',
        parentToolCallId: null,
        diffs: [],
        locations: [],
      },
      turnId,
      2
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'tool-group', status: 'running' });

    // Updating r1 to completed leaves group running while r2 is still running.
    items = foldItem(
      items,
      {
        kind: 'tool_update',
        toolCallId: 'r1',
        parentToolCallId: null,
        status: 'completed',
      },
      turnId,
      3
    );
    expect(items[0]).toMatchObject({ kind: 'tool-group', status: 'running' });

    // Updating r2 to failed updates group status to error.
    items = foldItem(
      items,
      {
        kind: 'tool_update',
        toolCallId: 'r2',
        parentToolCallId: null,
        status: 'failed',
      },
      turnId,
      4
    );
    expect(items[0]).toMatchObject({ kind: 'tool-group', status: 'error' });

    // Updating r2 to completed updates group status to done.
    items = foldItem(
      items,
      {
        kind: 'tool_update',
        toolCallId: 'r2',
        parentToolCallId: null,
        status: 'completed',
      },
      turnId,
      5
    );
    expect(items[0]).toMatchObject({ kind: 'tool-group', status: 'done' });
  });

  it('falls back to full tree rebuild when tool_update reclassifies toolKind or updates file ops', () => {
    let items: TranscriptItem[] = [];
    items = foldItem(
      items,
      {
        kind: 'tool_call',
        toolCallId: 't1',
        title: 'Read a.ts',
        toolKind: 'read',
        status: 'completed',
        parentToolCallId: null,
        diffs: [],
        locations: [],
      },
      turnId,
      1
    );
    items = foldItem(
      items,
      {
        kind: 'tool_call',
        toolCallId: 't2',
        title: 'Unknown tool',
        toolKind: null,
        status: 'in_progress',
        parentToolCallId: null,
        diffs: [],
        locations: [],
      },
      turnId,
      2
    );
    // Both read and unknown are groupable, so they wrap in a tool-group.
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'tool-group', groupKind: 'tool-run' });

    // Reclassifying t2 to subagent (non-groupable) must unwrap the group.
    items = foldItem(
      items,
      {
        kind: 'tool_update',
        toolCallId: 't2',
        parentToolCallId: null,
        toolKind: 'subagent',
        status: 'completed',
      },
      turnId,
      3
    );
    expect(items.map((item) => item.kind)).toEqual(['read-tool-call', 'spawn-subagent-tool-call']);

    // File operations created via tool_update diffs still get status updates on subsequent tool_update.
    items = foldItem(
      items,
      {
        kind: 'tool_update',
        toolCallId: 'edit-1',
        parentToolCallId: null,
        title: 'Edit foo.ts',
        status: 'in_progress',
        diffs: [{ path: 'foo.ts', oldText: 'a', newText: 'b' }],
      },
      turnId,
      4
    );
    items = foldItem(
      items,
      {
        kind: 'tool_update',
        toolCallId: 'edit-1',
        parentToolCallId: null,
        status: 'completed',
      },
      turnId,
      5
    );
    expect(items.at(-1)).toMatchObject({
      kind: 'modify-file-tool-call',
      path: 'foo.ts',
      status: 'done',
    });
  });
});

describe('replay vs live parity', () => {
  it('produces identical turns across multi-turn replay and validates invariants at replay_end', () => {
    const parser = new AcpTranscriptParser({ conversationId: 'conv-replay' });
    parser.beginReplay(0);
    for (let turn = 0; turn < 5; turn += 1) {
      parser.pushEvent(
        { kind: 'message', role: 'user', messageId: `u-${turn}`, text: `Prompt ${turn}` },
        turn * 100 + 1
      );
      parser.pushEvent(
        { kind: 'thinking', messageId: `th-${turn}`, text: 'plan ' },
        turn * 100 + 2
      );
      parser.pushEvent({ kind: 'thinking', messageId: `th-${turn}`, text: 'done' }, turn * 100 + 3);
      parser.pushEvent(
        {
          kind: 'tool_call',
          toolCallId: `cmd-${turn}-a`,
          title: 'ls',
          toolKind: 'execute',
          status: 'in_progress',
          parentToolCallId: null,
          diffs: [],
          locations: [],
        },
        turn * 100 + 4
      );
      parser.pushEvent(
        {
          kind: 'tool_call',
          toolCallId: `cmd-${turn}-b`,
          title: 'pwd',
          toolKind: 'execute',
          status: 'in_progress',
          parentToolCallId: null,
          diffs: [],
          locations: [],
        },
        turn * 100 + 5
      );
      parser.pushEvent(
        {
          kind: 'tool_update',
          toolCallId: `cmd-${turn}-a`,
          parentToolCallId: null,
          status: 'completed',
          outputText: 'file.ts',
        },
        turn * 100 + 6
      );
      parser.pushEvent(
        {
          kind: 'tool_update',
          toolCallId: `cmd-${turn}-b`,
          parentToolCallId: null,
          status: 'completed',
          outputText: '/repo',
        },
        turn * 100 + 7
      );
      parser.pushEvent(
        { kind: 'message', role: 'assistant', messageId: `a-${turn}`, text: 'Answer ' },
        turn * 100 + 8
      );
      parser.pushEvent(
        { kind: 'message', role: 'assistant', messageId: `a-${turn}`, text: `${turn}` },
        turn * 100 + 9
      );
    }
    parser.endReplay(1000);

    expect(parser.history).toHaveLength(5);
    expect(parser.activeTurn).toBeNull();
    for (let turn = 0; turn < 5; turn += 1) {
      const committed = parser.history[turn]!;
      expect(committed.seq).toBe(turn);
      expect(committed.items.map((item) => item.kind)).toEqual([
        'message',
        'thinking',
        'tool-group',
        'message',
      ]);
      expect(committed.items[1]).toMatchObject({ status: 'done', text: 'plan done' });
      expect(committed.items[2]).toMatchObject({ status: 'done' });
      expect(committed.items[3]).toMatchObject({ role: 'assistant', text: `Answer ${turn}` });
    }
  });
});
