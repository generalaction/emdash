import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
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
    ['C# parser and F# tooling', 'C# parser and F# tooling'],
    ['## Heading\nbody # not heading', 'Heading body # not heading'],
    ['####### not a heading', '####### not a heading'],
    ['> ## Note', 'Note'],
    ['- ## Steps', 'Steps'],
    ['1. ## Ordered', 'Ordered'],
  ])('strips %j', (input, expected) => {
    expect(stripMarkdown(input)).toBe(expected);
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it.each([
    ['unclosed images', (size: number) => '![]('.repeat(size / 4)],
    ['unclosed links', (size: number) => '[a]('.repeat(size / 4)],
    ['unclosed brackets', (size: number) => '['.repeat(size)],
    ['blank lines', (size: number) => `${'\n'.repeat(size)}x`],
    ['blank lines with spaces', (size: number) => `${' \n'.repeat(size / 2)}x`],
    [
      'blank lines before digits',
      (size: number) => `${'\n'.repeat(size / 2)}${'1'.repeat(size / 2)}x`,
    ],
  ])(
    'strips %s in linear time',
    (_name, markdown) => {
      const growth = measureGrowth((size) => stripMarkdown(markdown(size)), { size: 1_000 });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );

  it.each([
    ['![]('.repeat(250), '![]('.repeat(250)],
    ['[a]('.repeat(250), '[a]('.repeat(250)],
    [`${'\n'.repeat(1_000)}x`, 'x'],
    [`${' \n'.repeat(500)}x`, 'x'],
    [`${'\n'.repeat(500)}${'1'.repeat(500)}x`, `${'1'.repeat(500)}x`],
  ])('keeps the result for long input %#', (input, expected) => {
    expect(stripMarkdown(input)).toBe(expected);
  });
});
