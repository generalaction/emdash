import { describe, expect, it } from 'vitest';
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

  it('trims long runs in linear time', () => {
    const input = `a${'/'.repeat(200_000)}b${'/'.repeat(200_000)}`;
    const start = performance.now();
    expect(trimWhile(input, slash)).toBe(`a${'/'.repeat(200_000)}b`);
    expect(trimEndWhile(`a${'/'.repeat(200_000)}b`, slash)).toHaveLength(200_002);
    expect(performance.now() - start).toBeLessThan(250);
  });
});
