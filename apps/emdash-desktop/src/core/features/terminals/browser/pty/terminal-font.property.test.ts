/**
 * Property: a user's terminal font list survives as written, family by family.
 *
 * For every list of font family names (letters, digits, spaces, hyphens, accented letters; real
 * font names have no commas or quotes) written as a CSS font-family value, each name quoted:
 *   - the built value lists the user's families first, in order, each exactly once, then the
 *     built-in fallbacks that were not already listed;
 *   - building is idempotent: building the built value again changes nothing.
 *
 * Guards:
 *   88a2a2934e  (#2150) a font family list was collapsed into one quoted family (hand mutation:
 *               the value is quoted whole instead of split at top-level commas)
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildTerminalFontFamily } from '../../api/browser/pty/terminal-font';

function cssQuote(name: string): string {
  return `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Splits a built value back into family names, honouring double quotes and escapes. */
function parse(value: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < value.length) {
    while (value[i] === ' ' || value[i] === ',') i += 1;
    if (i >= value.length) break;
    if (value[i] === '"') {
      let name = '';
      i += 1;
      while (i < value.length && value[i] !== '"') {
        if (value[i] === '\\') i += 1;
        name += value[i];
        i += 1;
      }
      i += 1;
      out.push(name);
    } else {
      let name = '';
      while (i < value.length && value[i] !== ',') name += value[i++];
      out.push(name.trim());
    }
  }
  return out;
}

const name = fc
  .stringMatching(/^[A-Za-z0-9 \-é]{1,12}$/)
  .map((s) => s.trim())
  .filter((s) => s.length > 0 && !/^['"].*['"]$/.test(s));

describe('buildTerminalFontFamily (property)', () => {
  it('keeps every family the user listed, in order, then the fallbacks', () => {
    fc.assert(
      fc.property(fc.uniqueArray(name, { minLength: 1, maxLength: 4 }), (families) => {
        const built = buildTerminalFontFamily(families.map(cssQuote).join(', '));
        const parsed = parse(built);
        expect(parsed.slice(0, families.length)).toEqual(families);
        expect(new Set(parsed).size).toBe(parsed.length);
        expect(buildTerminalFontFamily(built)).toBe(built);
      })
    );
  });
});
