import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { extractAuthUrl, stripTrailingUrlPunctuation } from './auth';

describe('stripTrailingUrlPunctuation', () => {
  it.each([
    ['https://a.com/x', 'https://a.com/x'],
    ['https://a.com/x).', 'https://a.com/x'],
    ['https://a.com/x];,', 'https://a.com/x'],
    // Balanced brackets are not considered: the closing parenthesis is dropped too.
    ['https://a.com/(x)', 'https://a.com/(x'],
    ['https://a.com/x!', 'https://a.com/x!'],
  ])('strips %j', (input, expected) => {
    expect(stripTrailingUrlPunctuation(input)).toBe(expected);
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it(
    'strips a long punctuation run in linear time',
    () => {
      const url = (size: number) => `https://a/${')'.repeat(size)}x${').;,]'.repeat(size / 5)}`;
      expect(stripTrailingUrlPunctuation(url(1_000))).toBe(`https://a/${')'.repeat(1_000)}x`);
      const growth = measureGrowth((size) => stripTrailingUrlPunctuation(url(size)), {
        size: 1_000,
      });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});

describe('extractAuthUrl', () => {
  it.each([
    [
      'Open \x1b[4mhttps://auth.example.com/oauth?state=xyz\x1b[0m to sign in\r\n',
      'https://auth.example.com/oauth?state=xyz',
    ],
    [
      '\x1b]8;;https://auth.example.com/login\x07Click here\x1b]8;;\x07',
      'https://auth.example.com/login',
    ],
    ['\x1b[36mhttps://auth.example.com\x1b[0m', 'https://auth.example.com'],
    ['Visit (https://auth.example.com/verify).', 'https://auth.example.com/verify'],
    ['no url here', null],
  ])('extracts clean URL from %j', (chunk, expected) => {
    expect(extractAuthUrl(chunk)).toBe(expected);
  });
});
