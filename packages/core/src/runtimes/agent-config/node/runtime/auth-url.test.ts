import { describe, expect, it } from 'vitest';
import { stripTrailingUrlPunctuation } from './auth';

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

  it('strips a long punctuation run in linear time', () => {
    const input = `https://a/${')'.repeat(100_000)}x${').;,]'.repeat(20_000)}`;
    const start = performance.now();
    expect(stripTrailingUrlPunctuation(input)).toBe(`https://a/${')'.repeat(100_000)}x`);
    expect(performance.now() - start).toBeLessThan(250);
  });
});
