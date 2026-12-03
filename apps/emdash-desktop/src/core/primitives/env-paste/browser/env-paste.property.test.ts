import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseEnvAssignmentPaste, type EnvPasteEntry } from './env-paste';

// Pasting a dotenv file must give back exactly the assignments it contains, in order. Run count
// and seed come from tooling/vitest/setup-fast-check.mjs.

type Assignment = { entry: EnvPasteEntry; exported: boolean; padding: string };
type Line = Assignment | string;

const key = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,15}$/);

// A double-quoted value may hold anything except its own quote and a line terminator. The
// dotenv metacharacters are weighted up so comments, other quotes and `=` show up inside values.
const valueChar = fc.oneof(
  fc.constantFrom(' ', '\t', '#', ' #', '=', "'", '`', '\\', 'export '),
  fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 })
);
const quotedValue = fc
  .string({ unit: valueChar, maxLength: 12 })
  .filter((value) => !/["\r\n\u2028\u2029]/u.test(value));

const assignment: fc.Arbitrary<Assignment> = fc.record({
  entry: fc.record({ key, value: quotedValue }),
  exported: fc.boolean(),
  padding: fc.constantFrom('', ' ', '\t'),
});

const commentOrBlank = fc.oneof(
  fc.constant(''),
  fc
    .string({ unit: 'grapheme-ascii', maxLength: 20 })
    .filter((text) => !/[\r\n]/u.test(text))
    .map((text) => `# ${text}`)
);

const line: fc.Arbitrary<Line> = fc.oneof(
  { weight: 4, arbitrary: assignment },
  { weight: 1, arbitrary: commentOrBlank }
);

function render(item: Line): string {
  if (typeof item === 'string') return item;
  const { entry, exported, padding } = item;
  return `${padding}${exported ? 'export ' : ''}${entry.key}${padding}=${padding}"${entry.value}"`;
}

describe('parseEnvAssignmentPaste properties', () => {
  it('returns every quoted assignment of a pasted dotenv file, in order', () => {
    fc.assert(
      fc.property(fc.array(line, { maxLength: 8 }), fc.constantFrom('\n', '\r\n'), (lines, eol) => {
        const expected = lines.flatMap((item) => (typeof item === 'string' ? [] : [item.entry]));
        expect(parseEnvAssignmentPaste(lines.map(render).join(eol))).toEqual(expected);
      })
    );
  });
});
