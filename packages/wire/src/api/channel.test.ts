import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  liveCursorEntrySchema,
  liveCursorSchema,
  liveUpdateSchema,
  trimLiveLogSnapshot,
} from './channel';

describe('live protocol schemas', () => {
  it('parses live cursors and cursor entries', () => {
    expect(liveCursorSchema.parse({ generation: 1, sequence: 2 })).toEqual({
      generation: 1,
      sequence: 2,
    });
    expect(
      liveCursorEntrySchema.parse({
        model: 'files.tree',
        key: { rootPath: '/repo', sessionId: 'a' },
        cursor: { generation: 1, sequence: 2 },
      })
    ).toMatchObject({
      model: 'files.tree',
      cursor: { generation: 1, sequence: 2 },
    });
  });

  it('allows mutation IDs on live updates', () => {
    const update = liveUpdateSchema.parse({
      generation: 1,
      baseSequence: 0,
      sequence: 1,
      timestamp: 123,
      delta: [],
      mutationIds: ['m1'],
    });
    expect(update.mutationIds).toEqual(['m1']);
  });

  it('keeps transport-opaque delta values', () => {
    const delta = { chunk: 'hello' };
    const schema = liveUpdateSchema.extend({ delta: z.unknown() });
    expect(
      schema.parse({
        generation: 1,
        baseSequence: 0,
        sequence: 1,
        timestamp: 123,
        delta,
      }).delta
    ).toBe(delta);
  });
});

describe('trimLiveLogSnapshot', () => {
  const snapshot = (text: string, baseOffset = 100) => ({
    generation: 1,
    sequence: 7,
    timestamp: 0,
    data: { baseOffset, text, truncated: false },
  });

  it('returns a snapshot within the limit unchanged', () => {
    const input = snapshot('short\n');
    expect(trimLiveLogSnapshot(input, 100)).toBe(input);
  });

  it('keeps the tail from the next line start and moves the base offset with the cut', () => {
    const text = 'first line\nsecond line\nthird\n';
    const trimmed = trimLiveLogSnapshot(snapshot(text), 12);
    expect(trimmed.data.text).toBe('third\n');
    expect(trimmed.data.baseOffset).toBe(100 + text.length - 'third\n'.length);
    expect(trimmed.data.truncated).toBe(true);
    expect(trimmed.sequence).toBe(7);
  });

  it('never cuts inside a UTF-8 character when there is no line break', () => {
    const text = 'ééééé';
    const trimmed = trimLiveLogSnapshot(snapshot(text, 0), 5);
    expect(text.endsWith(trimmed.data.text)).toBe(true);
    expect(trimmed.data.baseOffset).toBe(new TextEncoder().encode(text).byteLength - 4);
  });

  it('leaves other snapshot shapes alone', () => {
    const other = { generation: 1, sequence: 1, timestamp: 0, data: { items: [1, 2, 3] } };
    expect(trimLiveLogSnapshot(other, 1)).toBe(other);
  });

  it('treats a non-positive or invalid size as zero, never moving past the end', () => {
    for (const size of [0, -5, Number.NaN]) {
      const trimmed = trimLiveLogSnapshot(snapshot('hello'), size);
      expect(trimmed.data.text).toBe('');
      expect(trimmed.data.baseOffset).toBe(105);
    }
  });
});
