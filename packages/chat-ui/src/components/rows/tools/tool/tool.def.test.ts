import type { SegmentCtx } from '@core/units';
import { describe, expect, it } from 'vitest';
import type { ToolNode } from '@/model';
import { toolFromItem } from './tool.def';

function searchItem(query: string) {
  return {
    kind: 'search-tool-call',
    id: 'search-1',
    seq: 0,
    toolCallId: 'call-1',
    title: 'Search',
    status: 'done',
    query,
  } satisfies Extract<ToolNode, { kind: 'search-tool-call' }>;
}

const ctx = {
  pendingToolCallIds: () => new Set<string>(),
} as SegmentCtx;

describe('toolFromItem', () => {
  it('preserves raw search queries that begin with search', () => {
    expect(toolFromItem(searchItem('search engine optimization'), ctx)).toMatchObject({
      name: 'Search',
      inputSummary: 'search engine optimization',
    });
  });

  it('preserves search summaries without the redundant prefix', () => {
    expect(toolFromItem(searchItem('SolidJS virtualized list patterns'), ctx)).toMatchObject({
      name: 'Search',
      inputSummary: 'SolidJS virtualized list patterns',
    });
  });

  it.each(['running', 'done'] as const)('labels a %s Codex collaboration wait', (status) => {
    const wait = {
      kind: 'unknown-tool-call',
      toolKind: 'other',
      id: 'tool-1',
      toolCallId: 'call-1',
      seq: 0,
      title: 'wait',
      name: 'wait',
      status,
    } satisfies ToolNode;
    expect(toolFromItem(wait, { ...ctx, providerId: 'codex' })).toMatchObject({
      name: 'Wait for subagent',
      status,
    });
    expect(toolFromItem(wait, { ...ctx, providerId: 'codex' }).inputSummary).toBeUndefined();
    expect(toolFromItem(wait, { ...ctx, providerId: 'claude' })).toMatchObject({
      name: 'wait',
      inputSummary: 'other',
    });
    expect(toolFromItem(wait, ctx).name).toBe('wait');
  });
});
