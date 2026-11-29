import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { stripTerminalControls } from './url-detector';

describe('preview URL detector stripTerminalControls', () => {
  it.each([
    ['plain', 'plain'],
    ['\x1b[1;32mok\x1b[0m', 'ok'],
    ['a\x1b]0;title\x07b', 'ab'],
    ['a\x1b]0;title\x1b\\b', 'ab'],
    ['line\r\n', 'line\n'],
    ['a\x1b]x', 'a\x1b]x'],
    // Carriage returns are removed first here, so one cannot split a sequence.
    ['\x1b\r]x\x07', ''],
  ])('strips %j', (input, expected) => {
    expect(stripTerminalControls(input)).toBe(expected);
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it(
    'strips repeated unterminated OSC sequences in linear time',
    () => {
      const growth = measureGrowth((size) => stripTerminalControls('\x1b]x'.repeat(size / 3)), {
        size: 1_000,
      });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});
