import { describe, expect, it } from 'vitest';
import { stripMarkdown } from './strip-markdown';

describe('stripMarkdown', () => {
  it.each([
    ['Fix **the** `bug` in [docs](https://example.com)', 'Fix the bug in docs'],
    ['![logo](a.png) Title\n\n- one\n- two', 'Title one two'],
    ['## Steps\n1. first\n2. second\n10. tenth', 'Steps first second tenth'],
    ['> quoted\n>not a quote', 'quoted >not a quote'],
    ['```ts\nconst a = 1;\n```\nafter', 'after'],
    ['* star\n+ plus\n  - nested', 'star plus nested'],
    ['\n\n\n- after blank lines', 'after blank lines'],
    [' \n \n* spaced', 'spaced'],
    ['line\r- carriage return', 'line\rcarriage return'],
    ['line\u2028- line separator', 'line\u2028line separator'],
    ['-not a list\n-\tlist with tab', '-not a list list with tab'],
    ['[[nested](a)](b)', '[nested](b)'],
    ['[a](b)[c](d) and [](empty) and [x]()', 'ac and [](empty) and [x]()'],
    ['![a](b)(c)', '(c)'],
    ['[a]\n(b)', '[a] (b)'],
    ['unclosed [link](https://x and ![img](y', 'unclosed [link](https://x and ![img](y'],
    ['~~gone~~ and *em* and **strong**', 'gone and em and strong'],
    ['1.no space\n2. ok', '1.no space ok'],
    ['price $1 [a$1](u)', 'price $1 a$1'],
  ])('strips %j', (input, expected) => {
    expect(stripMarkdown(input)).toBe(expected);
  });

  it.each([
    ['unclosed images', '![]('.repeat(25_000), '![]('.repeat(25_000)],
    ['unclosed links', '[a]('.repeat(25_000), '[a]('.repeat(25_000)],
    ['unclosed brackets', '['.repeat(100_000), '['.repeat(100_000)],
    ['blank lines', `${'\n'.repeat(100_000)}x`, 'x'],
    ['blank lines with spaces', `${' \n'.repeat(50_000)}x`, 'x'],
    [
      'blank lines before digits',
      `${'\n'.repeat(50_000)}${'1'.repeat(50_000)}x`,
      `${'1'.repeat(50_000)}x`,
    ],
  ])('strips %s in linear time', (_name, input, expected) => {
    const start = performance.now();
    expect(stripMarkdown(input)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(250);
  });
});
