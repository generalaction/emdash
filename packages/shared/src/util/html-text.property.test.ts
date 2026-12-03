/**
 * Properties of the HTML text helpers that read network HTML (issue bodies, catalog pages):
 * - decoding is exactly one pass: for every text t, decoding t with its `&`, `<`, `>`, quotes and
 *   any other characters written as named, decimal or hex references gives back t, so a decoded
 *   `&amp;lt;` stays the literal text `&lt;` and never becomes `<`;
 * - converting HTML to text never produces a tag that was not in the input as text: for every
 *   text t escaped into a paragraph, `htmlToText` gives back t.
 *
 * Guards (each fails with the defect put back):
 * - 8d75546a22 (#3477) issue and skill HTML was decoded with chained replaces, `&amp;` first, so
 *   `&amp;lt;` (and `&amp;#60;`) decoded twice into `<`
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeHtmlEntities, htmlToText } from './html-text';

const NAMED: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Text that looks like markup and references, so a second decoding pass would change it. */
const text = fc
  .array(
    fc.oneof(
      fc.string({ unit: 'grapheme-ascii', maxLength: 6 }),
      fc.constantFrom(
        '&lt;',
        '&amp;',
        '&#60;',
        '&#x3c;',
        '<script>',
        '</p>',
        '<',
        '>',
        '&',
        '"',
        "'",
        '🙂',
        'é'
      )
    ),
    { maxLength: 8 }
  )
  .map((parts) => parts.join(''));

/** Each character written plainly, by name, or as a decimal or hex reference. */
const encoded = (value: string) =>
  fc
    .array(fc.constantFrom('plain', 'named', 'decimal', 'hex'), {
      minLength: Array.from(value).length,
      maxLength: Array.from(value).length,
    })
    .map((styles) =>
      Array.from(value)
        .map((char, i) => {
          const code = char.codePointAt(0)!;
          const style = NAMED[char] && styles[i] === 'plain' ? 'named' : styles[i];
          if (style === 'named') return NAMED[char] ?? char;
          if (style === 'decimal') return `&#${code};`;
          if (style === 'hex') return `&#x${code.toString(16)};`;
          return char;
        })
        .join('')
    );

describe('HTML text helpers', () => {
  it('decode every character reference exactly once', () => {
    fc.assert(
      fc.property(
        text.chain((t) => fc.tuple(fc.constant(t), encoded(t))),
        ([t, html]) => {
          expect(decodeHtmlEntities(html)).toBe(t);
        }
      )
    );
  });

  it('give back escaped paragraph text unchanged', () => {
    const line = text.map((t) => t.replace(/\s+/g, ' ').trim()).filter((t) => t.length > 0);
    fc.assert(
      fc.property(
        line.chain((t) => fc.tuple(fc.constant(t), encoded(t))),
        ([t, html]) => {
          expect(htmlToText(`<p>${html}</p>`).trim()).toBe(t);
        }
      )
    );
  });
});
