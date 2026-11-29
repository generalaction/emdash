import { describe, expect, it } from 'vitest';
import { normalizeTerminalHttpUrl } from './terminal-url';

describe('normalizeTerminalHttpUrl', () => {
  it('trims unmatched trailing parentheses from terminal URLs', () => {
    expect(normalizeTerminalHttpUrl('http://localhost:3000/)')).toBe('http://localhost:3000/');
    expect(normalizeTerminalHttpUrl('http://localhost:3000/foo(bar))')).toBe(
      'http://localhost:3000/foo(bar)'
    );
  });

  it('preserves balanced parentheses inside terminal URLs', () => {
    expect(normalizeTerminalHttpUrl('http://localhost:3000/foo(bar)')).toBe(
      'http://localhost:3000/foo(bar)'
    );
  });

  it.each([
    ['http://[::1]', 'http://[::1]'],
    ['http://[::1].', 'http://[::1]'],
    ['http://[::1])', 'http://[::1]'],
    ['https://example.com/?a[0]=1', 'https://example.com/?a[0]=1'],
  ])('preserves balanced brackets: %s', (raw, url) => {
    expect(normalizeTerminalHttpUrl(raw)).toBe(url);
  });

  it.each([
    ['https://example.com/a]', 'https://example.com/a'],
    ['https://example.com/a].', 'https://example.com/a'],
    ['https://example.com/a.]', 'https://example.com/a'],
    ['https://example.com/a.)', 'https://example.com/a'],
  ])('trims unmatched closing brackets and the punctuation they expose: %s', (raw, url) => {
    expect(normalizeTerminalHttpUrl(raw)).toBe(url);
  });
});

describe('normalizeTerminalHttpUrl trailing punctuation', () => {
  it.each([
    ['http://a.com/x.', 'http://a.com/x'],
    ['http://a.com/x).', 'http://a.com/x'],
    ['http://a.com/(x)', 'http://a.com/(x)'],
    ['http://a.com/(x)).', 'http://a.com/(x)'],
    ['http://[::1]:3000/', 'http://[::1]:3000/'],
    ['http://[::1]:3000/].', 'http://[::1]:3000/'],
    ['http://a.com/x"}>;', 'http://a.com/x'],
    ['http://a.com/x]),', 'http://a.com/x'],
    ['http://a.com/a(b]c).', 'http://a.com/a(b]c)'],
    ['http://a.com/x.)?', 'http://a.com/x'],
    ['  http://a.com/x \n more', 'http://a.com/x'],
  ])('normalizes %j', (input, expected) => {
    expect(normalizeTerminalHttpUrl(input)).toBe(expected);
  });

  it.each([
    [
      'a "." run before text',
      `http://a/${'.'.repeat(100_000)}x`,
      `http://a/${'.'.repeat(100_000)}x`,
    ],
    ['an unmatched ")" run', `http://a/${')'.repeat(100_000)}`, 'http://a/'],
    ['alternating ")" and "."', `http://a/${').'.repeat(50_000)}`, 'http://a/'],
  ])('trims %s in linear time', (_name, input, expected) => {
    const start = performance.now();
    expect(normalizeTerminalHttpUrl(input)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(250);
  });
});
