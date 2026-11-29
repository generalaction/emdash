import type { SessionConfigState, TranscriptSubagent } from '@emdash/core/runtimes/acp/api/client';
import { describe, expect, it } from 'vitest';
import { selectedChoiceName, subagentStatusText } from './subagent-footer';

const config = (options: unknown[]) =>
  ({ options, availableCommands: [] }) as unknown as SessionConfigState;

const info = (patch: Partial<TranscriptSubagent>): TranscriptSubagent => ({
  kind: 'subagent-session',
  id: 'row',
  seq: 0,
  sessionId: 'child',
  state: 'running',
  startedAt: 0,
  ...patch,
});

describe('subagent footer', () => {
  it('names the selected model and thinking level', () => {
    const options = config([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'haiku',
        options: [
          { value: 'default', name: 'Default (recommended)', description: 'Opus 5.5' },
          { value: 'haiku', name: 'Haiku 5.5' },
        ],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'medium',
        options: [{ value: 'medium', name: 'Medium' }],
      },
    ]);
    expect(selectedChoiceName(options, 'model')).toBe('Haiku 5.5');
    expect(selectedChoiceName(options, 'thought_level')).toBe('Medium');
    expect(selectedChoiceName(options, 'mode')).toBeUndefined();
    expect(selectedChoiceName(null, 'model')).toBeUndefined();
  });

  it('names the model behind the default choice', () => {
    const options = config([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default (recommended)', description: 'Opus 5.5' }],
      },
    ]);
    expect(selectedChoiceName(options, 'model')).toBe('Opus 5.5');
  });

  it.each([
    [{ state: 'running' as const }, 12_000, 'Running · 12s'],
    [
      { state: 'idle' as const, outcome: 'completed' as const, endedAt: 35_000 },
      99_000,
      'Completed in 35s',
    ],
    [
      { state: 'idle' as const, outcome: 'failed' as const, endedAt: 5_000 },
      99_000,
      'Failed after 5s',
    ],
    [
      { state: 'idle' as const, outcome: 'cancelled' as const, endedAt: 5_000 },
      99_000,
      'Stopped after 5s',
    ],
    [{ state: 'unknown' as const }, 99_000, 'Status unknown'],
    [
      {
        state: 'idle' as const,
        outcome: 'completed' as const,
        endedAt: 0,
        replayed: true as const,
      },
      99_000,
      'Completed',
    ],
  ])('describes %j', (patch, now, text) => {
    expect(subagentStatusText(info(patch), now)).toBe(text);
  });
});
