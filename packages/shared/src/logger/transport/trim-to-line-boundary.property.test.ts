import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { trimToLineBoundary } from './index';

// Law: a value within the UTF-8 byte budget is returned unchanged; an
// over-budget value is cut to the longest run of whole trailing lines that fits
// the budget together with the line break in front of it.
//
// Guards 9329010a47 (diagnostic log review), trim half: the budget was measured
// in UTF-16 code units, so a tail of multi-byte text (CJK, emoji) passed as
// "within budget" while its UTF-8 size exceeded the attachment limit. Its
// unhandled-rejection flush-and-exit half is not tested here.

// Lines biased toward multi-byte characters and empty lines.
const char = fc.constantFrom('a', 'z', ' ', 'é', 'ß', '中', '文', '😀', '🚀', '\t');
const line = fc.array(char, { maxLength: 12 }).map((chars) => chars.join(''));
const logText = fc
  .tuple(fc.array(line, { maxLength: 12 }), fc.boolean())
  .map(([lines, trailingNewline]) => lines.join('\n') + (trailingNewline ? '\n' : ''));

const bytes = (value: string) => Buffer.byteLength(value, 'utf8');

describe('trimToLineBoundary properties', () => {
  it('returns a value within the byte budget unchanged', () => {
    fc.assert(
      fc.property(logText, fc.nat(64), (value, slack) => {
        expect(trimToLineBoundary(value, bytes(value) + slack)).toBe(value);
      })
    );
  });

  it('keeps the longest run of whole trailing lines that fits the byte budget', () => {
    // Over-budget text of two or more lines, the first and last non-empty, whose
    // last line with the line break before it fits the budget; built directly
    // rather than filtered. A tail with no line break
    // inside the budget is not covered by this property.
    const overBudget = fc
      .tuple(line, char, fc.array(line, { maxLength: 10 }), line, char)
      .map(([first, start, middle, last, end]) => [first + start, ...middle, last + end])
      .chain((lines) => {
        const value = lines.join('\n');
        const min = bytes(lines.at(-1)!) + 1;
        return fc.tuple(fc.constant(lines), fc.integer({ min, max: bytes(value) - 1 }));
      });
    fc.assert(
      fc.property(overBudget, ([lines, maxBytes]) => {
        const trimmed = trimToLineBoundary(lines.join('\n'), maxBytes);
        const tail = (from: number) => lines.slice(from).join('\n');
        // The result is whole trailing lines: everything after some line break.
        const from = lines.findIndex((_, i) => i > 0 && tail(i) === trimmed);
        expect(from).toBeGreaterThan(0);
        expect(bytes(trimmed)).toBeLessThanOrEqual(maxBytes);
        // One more line, with the line break in front of it, would not fit.
        expect(bytes(tail(from - 1)) + 1).toBeGreaterThan(maxBytes);
      })
    );
  });
});
