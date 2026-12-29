/**
 * Property: normalizing a branch prefix removes exactly the leading and trailing run of
 * whitespace and '/' characters, in any order, and nothing else.
 *
 * Laws, for every string:
 *  - the result neither starts nor ends with whitespace or '/';
 *  - the input is the result wrapped only in whitespace and '/' (internal text is untouched);
 *  - normalizing again changes nothing, so the write and read sides of a setting agree.
 *
 * Guards: whitespace was trimmed once, before the slashes, so "/ foo /" kept its inner
 * spaces (" foo ") and each further pass gave a different prefix.
 */
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { normalizeBranchPrefix } from './branch-prefix';

const isEdge = (char: string) => char === '/' || char.trim() === '';
const onlyEdges = (text: string) => text.split('').every(isEdge);

const prefixText = fc.oneof(
  fc
    .array(
      fc.constantFrom(
        '/',
        ' ',
        '\t',
        '\n',
        '\u00a0',
        '\u3000',
        '\ufeff',
        '\0',
        'a',
        'x/y',
        'é',
        '🌱'
      ),
      { maxLength: 10 }
    )
    .map((parts) => parts.join('')),
  fc.string({ unit: 'binary' })
);

function fail(text: string, out: string, law: string): never {
  throw new Error(
    `normalizeBranchPrefix(${JSON.stringify(text)}) = ${JSON.stringify(out)}: ${law}`
  );
}

describe('normalizeBranchPrefix (property)', () => {
  it('strips exactly the surrounding whitespace and slashes, and is idempotent', () => {
    fc.assert(
      fc.property(prefixText, (text) => {
        const out = normalizeBranchPrefix(text);
        if (out !== '' && (isEdge(out[0]) || isEdge(out[out.length - 1]))) {
          fail(text, out, 'has a leading or trailing separator');
        }
        // The result starts with the first character that is not an edge, so the first match is it.
        const at = text.indexOf(out);
        if (at === -1 || !onlyEdges(text.slice(0, at)) || !onlyEdges(text.slice(at + out.length))) {
          fail(text, out, 'changed more than the surrounding whitespace and slashes');
        }
        if (normalizeBranchPrefix(out) !== out) fail(text, out, 'is not idempotent');
      })
    );
  });
});
