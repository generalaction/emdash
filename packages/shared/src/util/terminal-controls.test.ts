import { describe, expect, it } from 'vitest';
import {
  GROWTH_TEST_TIMEOUT_MS,
  LINEAR_GROWTH_LIMIT,
  measureGrowth,
} from '../testing/measure-growth';
import { stripBelTerminatedOsc } from './terminal-controls';

describe('stripBelTerminatedOsc', () => {
  it.each([
    ['', ''],
    ['plain text', 'plain text'],
    ['a\x1b]0;title\x07b', 'ab'],
    ['\x1b]\x07', ''],
    ['\x1b]8;;http://a\x07link\x1b]8;;\x07', 'link'],
    ['a\x1b]x', 'a\x1b]x'],
    ['\x1b]x\x1b]y\x07z', 'z'],
    ['\x07\x1b]x\x07\x07', '\x07\x07'],
    ['\x1b]x\x1b\\y', '\x1b]x\x1b\\y'],
    ['\x1b\x1b]x\x07', '\x1b'],
  ])('strips %j', (input, expected) => {
    expect(stripBelTerminatedOsc(input)).toBe(expected);
    expect(input.replace(/\x1b\][^\x07]*\x07/g, '')).toBe(expected);
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it(
    'handles repeated unterminated sequences in linear time',
    () => {
      const growth = measureGrowth((size) => stripBelTerminatedOsc('\x1b]x'.repeat(size / 3)), {
        size: 1_000,
      });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});
