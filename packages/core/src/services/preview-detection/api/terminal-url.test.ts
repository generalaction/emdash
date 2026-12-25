import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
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

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it.each([
    ['a "." run before text', (size: number) => `http://a/${'.'.repeat(size)}x`],
    ['an unmatched ")" run', (size: number) => `http://a/${')'.repeat(size)}`],
    ['alternating ")" and "."', (size: number) => `http://a/${').'.repeat(size / 2)}`],
  ])(
    'trims %s in linear time',
    (_name, url) => {
      const growth = measureGrowth((size) => normalizeTerminalHttpUrl(url(size)), { size: 1_000 });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );

  it.each([
    [`http://a/${'.'.repeat(1_000)}x`, `http://a/${'.'.repeat(1_000)}x`],
    [`http://a/${')'.repeat(1_000)}`, 'http://a/'],
    [`http://a/${').'.repeat(500)}`, 'http://a/'],
  ])('keeps the result for long runs', (input, expected) => {
    expect(normalizeTerminalHttpUrl(input)).toBe(expected);
  });
});

describe('normalizeTerminalHttpUrl surrounding text', () => {
  it('removes terminal text after the URL', () => {
    expect(normalizeTerminalHttpUrl('https://example.com/path (375')).toBe(
      'https://example.com/path'
    );
    expect(normalizeTerminalHttpUrl('https://github.com/acme/repo/pull/593 (375')).toBe(
      'https://github.com/acme/repo/pull/593'
    );
    expect(normalizeTerminalHttpUrl('https://example.com/path\t(375')).toBe(
      'https://example.com/path'
    );
  });

  it('joins URLs split by line breaks', () => {
    expect(normalizeTerminalHttpUrl('https://example.com/long-\npath')).toBe(
      'https://example.com/long-path'
    );
    expect(
      normalizeTerminalHttpUrl(
        'https://uploads.linear.app/d402fa9e-639b-4d1b-837a-c271947359e6/92132495-d5d\n  4-416f-806a-b47089d82878/ad04fc4b-50c0-4770-add5-2d182feb1d24'
      )
    ).toBe(
      'https://uploads.linear.app/d402fa9e-639b-4d1b-837a-c271947359e6/92132495-d5d4-416f-806a-b47089d82878/ad04fc4b-50c0-4770-add5-2d182feb1d24'
    );
  });

  it('does not join unrelated text on the next line', () => {
    expect(normalizeTerminalHttpUrl('https://example.com/path\nStatus: Todo')).toBe(
      'https://example.com/path'
    );
    expect(normalizeTerminalHttpUrl('https://example.com/path\n  Status: Todo')).toBe(
      'https://example.com/path'
    );
  });
});
