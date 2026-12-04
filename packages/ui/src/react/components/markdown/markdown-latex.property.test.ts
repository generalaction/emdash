// Properties of normalizeLatexDelimiters: for any mix of prose, LaTeX/dollar math and code, the
// output equals the documented rewrite (math to dollars, display math on its own `$$` lines,
// code and prose byte for byte), and it terminates on any delimiter-heavy input.
//
// Guards:
// - a515ad92f7 (#1946, the multiline part) \(...\), \[...\] and $$...$$ whose source spans lines
//   are found and rewritten (the closing-delimiter search crosses newlines)
// - 6bc9023972 (#1946) adjacent display math blocks each get their own `$$` lines
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeLatexDelimiters } from './markdown-latex';

type Segment =
  | { kind: 'prose'; text: string }
  | { kind: 'inline'; math: string }
  | { kind: 'display'; math: string; open: '\\[' | '$$' }
  | { kind: 'codeSpan'; text: string }
  | { kind: 'fence'; marker: string; body: string };

const letters = 'abcxyz';
const word = fc.string({ unit: fc.constantFrom(...letters.split('')), minLength: 1, maxLength: 5 });

/** Prose with no `$`, backslash, backtick or tilde, so it never opens math or code. */
const prose = fc.string({
  unit: fc.constantFrom(...`${letters} .,:;!?()[]{}\n\t-+=*#`.split('')),
  minLength: 1,
  maxLength: 12,
});

/**
 * LaTeX source. Backslashes only start commands (`\frac`), so a source never contains a
 * closing delimiter or escapes one, and it may span lines and carry outer whitespace.
 */
const math = fc
  .array(
    fc.oneof(
      word,
      word.map((w) => `\\${w}`),
      fc.constantFrom('^', '_', '{', '}', '+', '=', ' ', '\n', '\n\n', '  ', '(', ')', '[', ']')
    ),
    { maxLength: 8 }
  )
  .map((parts) => parts.join(''));

/** Code content that holds every math delimiter but cannot close the code early. */
const codeText = fc
  .array(fc.constantFrom('\\(', '\\)', '\\[', '\\]', '$$', '$', 'a', ' ', '{x}'), {
    minLength: 1,
    maxLength: 6,
  })
  .map((parts) => parts.join(''));

const baseSegment: fc.Arbitrary<Segment> = fc.oneof(
  prose.map((text) => ({ kind: 'prose' as const, text })),
  math.map((m) => ({ kind: 'inline' as const, math: m })),
  fc
    .tuple(math, fc.constantFrom('\\[' as const, '$$' as const))
    .map(([m, open]) => ({ kind: 'display' as const, math: m, open })),
  codeText
    .filter((text) => !text.includes('\n'))
    .map((text) => ({ kind: 'codeSpan' as const, text }))
);

const fence = (markers: string[]) =>
  fc
    .tuple(fc.constantFrom(...markers), fc.array(codeText, { maxLength: 3 }))
    .map(([marker, lines]): Segment => ({ kind: 'fence', marker, body: lines.join('\n') }));

/**
 * Tilde fences may appear anywhere. A backtick fence only ends the message: the model does not
 * describe text after a closing backtick fence.
 */
const segments: fc.Arbitrary<Segment[]> = fc
  .tuple(
    fc.array(fc.oneof(baseSegment, fence(['~~~', '~~~~'])), { maxLength: 8 }),
    fc.option(fence(['```', '````']), { nil: undefined })
  )
  .map(([body, last]) => (last ? [...body, last] : body));

const render = (segments: Segment[]): string =>
  segments
    .map((s) => {
      switch (s.kind) {
        case 'prose':
          return s.text;
        case 'inline':
          return `\\(${s.math}\\)`;
        case 'display':
          return s.open === '$$' ? `$$${s.math}$$` : `\\[${s.math}\\]`;
        case 'codeSpan':
          return `\`${s.text}\``;
        case 'fence':
          // A fence must start a line; the trailing newline keeps the next segment outside it.
          return `\n${s.marker}\n${s.body}\n${s.marker}\n`;
      }
    })
    .join('');

/**
 * The documented rewrite: inline math becomes `$…$`; display math becomes a `$$` block on
 * its own lines, after trimming trailing whitespace before it; everything else (prose, code
 * spans, fenced code) is copied byte for byte.
 */
const model = (segments: Segment[]): string => {
  let out = '';
  for (const s of segments) {
    if (s.kind === 'inline') {
      out += `$${s.math.trim()}$`;
    } else if (s.kind === 'display') {
      out = out.trimEnd();
      out += `${out.length > 0 ? '\n' : ''}$$\n${s.math.trim()}\n$$\n`;
    } else {
      out += render([s]);
    }
  }
  return out;
};

describe('normalizeLatexDelimiters properties', () => {
  it(
    'for every mix of prose, \\(…\\), \\[…\\], $$…$$, code spans and tilde fences (and a ' +
      'final backtick fence), the output equals the rewrite model (code and prose byte for byte)',
    () => {
      fc.assert(
        fc.property(segments, (mix) => {
          expect(normalizeLatexDelimiters(render(mix))).toBe(model(mix));
        })
      );
    }
  );

  it(
    'for every run of display math blocks between prose, every `$$` in the output is a ' +
      'line of its own and every block source appears trimmed between two of them',
    () => {
      const displayOnly = fc.array(
        fc.oneof(
          prose.map((text) => ({ kind: 'prose' as const, text })),
          fc
            .tuple(math, fc.constantFrom('\\[' as const, '$$' as const))
            .map(([m, open]) => ({ kind: 'display' as const, math: m, open }))
        ),
        { minLength: 1, maxLength: 6 }
      );
      fc.assert(
        fc.property(displayOnly, (segments) => {
          const output = normalizeLatexDelimiters(render(segments));
          const lines = output.split('\n');
          for (const line of lines) {
            if (line.includes('$$')) expect(line).toBe('$$');
          }
          const displays = segments.filter((s) => s.kind === 'display');
          expect(lines.filter((line) => line === '$$')).toHaveLength(displays.length * 2);
          for (const s of displays) expect(output).toContain(`$$\n${s.math.trim()}\n$$\n`);
        })
      );
    }
  );

  it('for every input over a delimiter-heavy alphabet, normalising terminates without throwing', () => {
    const unit = fc.constantFrom('\\(', '\\)', '\\[', '\\]', '$$', '$', '`', '```', '~~~', '\\');
    fc.assert(
      fc.property(fc.string({ unit: fc.oneof(unit, fc.constantFrom('a', ' ', '\n')) }), (s) => {
        expect(typeof normalizeLatexDelimiters(s)).toBe('string');
      })
    );
  });
});
