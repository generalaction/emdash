import { describe, expect, it } from 'vitest';
import { formatElapsed, subagentPresentation } from './subagent-presentation';
import type { TranscriptSubagent } from './subagents';

const item = (patch: Partial<TranscriptSubagent>): TranscriptSubagent => ({
  kind: 'subagent-session',
  id: 'turn:subagent:child',
  seq: 0,
  sessionId: 'child',
  state: 'running',
  startedAt: 0,
  ...patch,
});

describe('subagent row presentation', () => {
  it.each([
    [{ state: 'running' }, 'Running', 'running', true],
    [{ state: 'requires_action' }, 'Needs input', 'running', true],
    [{ state: 'idle', outcome: 'completed' }, 'Completed', 'done', false],
    [{ state: 'idle', outcome: 'failed' }, 'Failed', 'failed', false],
    [{ state: 'idle', outcome: 'cancelled' }, 'Stopped', 'stopped', false],
    [{ state: 'idle' }, 'Stopped', 'stopped', false],
    [{ state: 'unknown', outcome: 'completed' }, 'Completed', 'done', false],
    [{ state: 'unknown' }, 'Unknown', 'stopped', false],
  ] as const)('shows %j as %s', (patch, label, tone, working) => {
    expect(subagentPresentation(item(patch))).toEqual({ label, tone, working });
  });

  it.each([
    [0, '0s'],
    [18_400, '18s'],
    [61_000, '1m 1s'],
    [3_725_000, '1h 2m'],
    [-5, '0s'],
  ])('formats %d ms as %s', (ms, text) => {
    expect(formatElapsed(ms)).toBe(text);
  });
});
