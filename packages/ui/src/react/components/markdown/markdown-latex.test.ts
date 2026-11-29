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

  it.each([
    ['unclosed inline openers', '\\('.repeat(50_000), '\\('.repeat(50_000)],
    ['unclosed display openers', '\\['.repeat(50_000), '\\['.repeat(50_000)],
    ['escaped dollar closers', `$$${'\\$$'.repeat(30_000)}`, `$$${'\\$$'.repeat(30_000)}`],
    ['repeated display blocks', '$$a$$'.repeat(40_000), '$$\na\n$$\n'.repeat(40_000)],
    ['repeated bracket display blocks', '\\[a\\]'.repeat(40_000), '$$\na\n$$\n'.repeat(40_000)],
    ['indented lines', '\n \t'.repeat(50_000), '\n \t'.repeat(50_000)],
    // Mid-line, so the run opens a code span rather than a fence.
    ['a long unclosed backtick run', `a${'`'.repeat(100_000)}x`, `a${'`'.repeat(100_000)}x`],
    [
      'a backtick run before text',
      `a${'`'.repeat(50_000)}${'b'.repeat(50_000)}`,
      `a${'`'.repeat(50_000)}${'b'.repeat(50_000)}`,
    ],
    ['shrinking backtick runs', shrinkingTickRuns(400), shrinkingTickRuns(400)],
  ])('normalizes %s in linear time', (_name, input, expected) => {
    const start = performance.now();
    expect(normalizeLatexDelimiters(input)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(250);
  });
});
