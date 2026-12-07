import type { SegmentCtx } from '@core/units';
import { describe, expect, it } from 'vitest';
import { subagentFromItem, subagentPhase } from './subagent.def';

describe('subagentPhase', () => {
  it('maps cancelled outcome to stopped only when status is error', () => {
    expect(subagentPhase({ status: 'error', outcome: 'cancelled' })).toBe('stopped');
    expect(subagentPhase({ status: 'running', agentId: 'child-1', outcome: 'cancelled' })).toBe(
      'running'
    );
    expect(subagentPhase({ status: 'done', outcome: 'cancelled' })).toBe('completed');
    expect(subagentPhase({ status: 'error' })).toBe('failed');
    expect(subagentPhase({ status: 'done' })).toBe('completed');
    expect(subagentPhase({ status: 'running' })).toBe('spawning');
    expect(subagentPhase({ status: 'running', agentId: 'child-1' })).toBe('running');
  });

  it('forwards cancelled outcome into subagentFromItem', () => {
    const ctx = {
      pendingToolCallIds: () => new Set<string>(),
    } as unknown as SegmentCtx;
    const result = subagentFromItem(
      {
        kind: 'spawn-subagent-tool-call',
        id: 't0:tool:call-1',
        seq: 1,
        toolCallId: 'call-1',
        title: 'Inspect repo',
        name: 'Inspect repo',
        status: 'error',
        outcome: 'cancelled',
      },
      ctx
    );
    expect(result).toMatchObject({
      status: 'error',
      outcome: 'cancelled',
      phase: 'stopped',
    });
  });
});
