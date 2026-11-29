import { describe, expect, it } from 'vitest';
import {
  GROWTH_TEST_TIMEOUT_MS,
  LINEAR_GROWTH_LIMIT,
  measureGrowth,
} from '../testing/measure-growth';
import { isOneOf, trimEndWhile, trimStartWhile, trimWhile } from './trim';

const slash = isOneOf('/');

describe('trim helpers', () => {
  it.each([
    ['', '', '', ''],
    ['/', '', '', ''],
    ['///', '', '', ''],
    ['a', 'a', 'a', 'a'],
    ['/a/', 'a/', '/a', 'a'],
    ['//a//b//', 'a//b//', '//a//b', 'a//b'],
    ['a/b', 'a/b', 'a/b', 'a/b'],
    ['\\a\\', '\\a\\', '\\a\\', '\\a\\'],
  ])('trims slashes from %j', (input, start, end, both) => {
    expect(trimStartWhile(input, slash)).toBe(start);
    expect(trimEndWhile(input, slash)).toBe(end);
    expect(trimWhile(input, slash)).toBe(both);
    expect(input.replace(/^\/+/, '')).toBe(start);
    expect(input.replace(/\/+$/, '')).toBe(end);
    expect(input.replace(/^\/+|\/+$/g, '')).toBe(both);
  });

  it('treats each UTF-16 code unit as one character', () => {
    expect(trimEndWhile('a😀', isOneOf('😀'))).toBe('a');
    expect(trimEndWhile('a😀', isOneOf('\ude00'))).toBe('a\ud83d');
    expect(trimWhile('-_x_-', isOneOf('-_'))).toBe('x');
  });

  it('returns the same string when nothing is trimmed', () => {
    const value = 'keep';
    expect(trimWhile(value, slash)).toBe(value);
  });

  // Only end trims: a start-anchored /^x+/ was never quadratic, so there is nothing to guard.
  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it.each([
    [
      'trimEndWhile',
      (size: number) => trimEndWhile(`${'/'.repeat(size)}a${'/'.repeat(size)}`, slash),
    ],
    ['trimWhile', (size: number) => trimWhile(`a${'/'.repeat(size)}b${'/'.repeat(size)}`, slash)],
  ])(
    '%s trims long runs in linear time',
    (_name, trim) => {
      const growth = measureGrowth(trim, { size: 1_000 });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});
