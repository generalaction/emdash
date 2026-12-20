import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { normalizeLatexDelimiters } from './markdown-latex';

const shrinkingTickRuns = (longest: number) =>
  Array.from({ length: longest }, (_, index) => `${'`'.repeat(longest - index)}a`).join('');

describe('normalizeLatexDelimiters', () => {
  it('normalizes common LaTeX inline and display delimiters', () => {
    expect(normalizeLatexDelimiters('Inline \\(x^2\\) and display:\n\\[\nx^2\n\\]')).toBe(
      'Inline $x^2$ and display:\n$$\nx^2\n$$\n'
    );
  });

  it('puts dollar display math delimiters on their own lines', () => {
    expect(normalizeLatexDelimiters('Before\n$$a\n\n\\iff\n\nb$$\nAfter')).toBe(
      'Before\n$$\na\n\n\\iff\n\nb\n$$\n\nAfter'
    );
  });

  it('separates adjacent display math blocks in prose', () => {
    expect(normalizeLatexDelimiters('Für $x=1$: $$ 8=3A $$$$ A=\\frac{8}{3} $$ Weiter')).toBe(
      'Für $x=1$:\n$$\n8=3A\n$$\n$$\nA=\\frac{8}{3}\n$$\n Weiter'
    );
  });

  it('does not rewrite delimiters inside code spans or fenced code blocks', () => {
    const content = ['`\\(x\\)`', '', '```md', '\\[', 'x', '\\]', '```', '', '\\(y\\)'].join('\n');

    expect(normalizeLatexDelimiters(content)).toBe(
      ['`\\(x\\)`', '', '```md', '\\[', 'x', '\\]', '```', '', '$y$'].join('\n')
    );
  });

  it('leaves unmatched delimiters untouched', () => {
    expect(normalizeLatexDelimiters('Broken \\(x')).toBe('Broken \\(x');
  });

  it.each([
    ['Inline \\(x^2\\) and \\(y\\)', 'Inline $x^2$ and $y$'],
    ['Display \\[a\\] then \\[b\\]', 'Display\n$$\na\n$$\n then\n$$\nb\n$$\n'],
    ['$$a$$ $$b$$', '$$\na\n$$\n$$\nb\n$$\n'],
    ['Text   \n\n$$x$$  tail', 'Text\n$$\nx\n$$\n  tail'],
    ['Unclosed \\( and \\[ and $$', 'Unclosed \\( and \\[ and $$'],
    ['Escaped \\\\(not\\\\) math', 'Escaped \\\\(not\\\\) math'],
    ['`\\(code\\)` and ``\\(two\\)``', '`\\(code\\)` and ``\\(two\\)``'],
    ['```\n\\(fenced\\)\n```\n\\(after\\)', '```\n\\(fenced\\)\n```\n$after$'],
    ['  ~~~\n\\(tilde fence\\)\n~~~~\n\\(after\\)', '  ~~~\n\\(tilde fence\\)\n~~~~\n$after$'],
    ['\\(a \\[b\\] c\\)', '$a \\[b\\] c$'],
    ['\\[a\\)\\]', '$$\na\\)\n$$\n'],
    // Code spans: an opener with no equal-length closer falls back to its shorter suffixes.
    ['```a``', '```a``'],
    ['``a`b`', '``a`b`'],
    ['`a ``b``', '`a ``b``'],
    ['```x```\\(y\\)', '```x```\\(y\\)'],
    ['`\\(a\\)` \\(b\\)', '`\\(a\\)` $b$'],
    ['``\\(a\\)`', '``\\(a\\)`'],
    ['x ``` y ` \\(z\\)', 'x ``` y ` $z$'],
    ['````a``b`c', '````a``b`c'],
    ['`', '`'],
  ])('normalizes %j', (input, expected) => {
    expect(normalizeLatexDelimiters(input)).toBe(expected);
  });

  it('normalizes math after a closing backtick fence when backticks appear later', () => {
    expect(normalizeLatexDelimiters('```ts\nconst a = 1;\n```\nThen \\(a + 1\\) uses `a`.')).toBe(
      '```ts\nconst a = 1;\n```\nThen $a + 1$ uses `a`.'
    );

    expect(normalizeLatexDelimiters('```\ncode1\n```\n\\(x + 1\\)\n```\ncode2\n```')).toBe(
      '```\ncode1\n```\n$x + 1$\n```\ncode2\n```'
    );
  });

  it('keeps literal fence-like lines with trailing text inside fenced code blocks', () => {
    const withInfoString = ['```md', '```ts', '\\(x\\)', '```'].join('\n');
    expect(normalizeLatexDelimiters(withInfoString)).toBe(withInfoString);

    const withSpacedTrailingText = ['```md', '```   ts', '\\(x\\)', '```'].join('\n');
    expect(normalizeLatexDelimiters(withSpacedTrailingText)).toBe(withSpacedTrailingText);

    const withTabTrailingText = ['```md', '```\tfoo', '\\(x\\)', '```'].join('\n');
    expect(normalizeLatexDelimiters(withTabTrailingText)).toBe(withTabTrailingText);

    const withTildeTrailingText = ['~~~md', '~~~ts', '\\(x\\)', '~~~'].join('\n');
    expect(normalizeLatexDelimiters(withTildeTrailingText)).toBe(withTildeTrailingText);

    // Optional spaces or tabs after the closing fence still close the block.
    expect(normalizeLatexDelimiters('```md\n\\(in\\)\n``` \t \n\\(out\\)')).toBe(
      '```md\n\\(in\\)\n``` \t \n$out$'
    );
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it.each([
    ['unclosed inline openers', 1_000, (size: number) => '\\('.repeat(size / 2)],
    ['unclosed display openers', 1_000, (size: number) => '\\['.repeat(size / 2)],
    // Copying the accumulated output only dominates once the output is large.
    ['repeated display blocks', 20_000, (size: number) => '$$a$$'.repeat(size / 5)],
    ['repeated bracket display blocks', 20_000, (size: number) => '\\[a\\]'.repeat(size / 6)],
    // Mid-line, so the run opens a code span rather than a fence.
    ['a long unclosed backtick run', 1_000, (size: number) => `a${'`'.repeat(size)}x`],
    [
      'a backtick run before text',
      1_000,
      (size: number) => `a${'`'.repeat(size / 2)}${'b'.repeat(size / 2)}`,
    ],
  ])(
    'normalizes %s in linear time',
    (_name, size, markdown) => {
      const growth = measureGrowth((length) => normalizeLatexDelimiters(markdown(length)), {
        size,
      });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );

  it.each([
    ['\\('.repeat(500), '\\('.repeat(500)],
    ['$$a$$'.repeat(500), '$$\na\n$$\n'.repeat(500)],
    ['\\[a\\]'.repeat(500), '$$\na\n$$\n'.repeat(500)],
    [`a${'`'.repeat(1_000)}x`, `a${'`'.repeat(1_000)}x`],
    [shrinkingTickRuns(100), shrinkingTickRuns(100)],
  ])('keeps the result for long input %#', (input, expected) => {
    expect(normalizeLatexDelimiters(input)).toBe(expected);
  });
});
