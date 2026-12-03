// Law: for every table of cells within the preview limits, parsing its fully quoted RFC 4180
// serialisation, with any line end and with or without a trailing line end, yields the same rows.
// Guards: 6d1f46afac (#3253) keep an empty quoted csv row (`""`) without a trailing newline
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MAX_PREVIEW_COLUMNS, MAX_PREVIEW_ROWS, parseCsv } from './csv-parser';

// Cells over the characters that matter to CSV framing, plus ordinary text and the empty cell.
const cellArb = fc.oneof(
  fc.constant(''),
  fc.string({ unit: fc.constantFrom('a', 'b', ' ', ',', '"', '\n', '\r'), maxLength: 6 }),
  fc.string({ maxLength: 6 })
);
// A row of one empty cell serialises to just `""`: the shape whose framing is most fragile.
const rowArb = fc.oneof(
  { arbitrary: fc.constant<string[]>(['']), weight: 1 },
  { arbitrary: fc.array(cellArb, { minLength: 1, maxLength: 5 }), weight: 2 }
);
const rowsArb = fc.array(rowArb, { minLength: 1, maxLength: 6 });
const lineEndArb = fc.constantFrom('\n', '\r\n', '\r');

/** RFC 4180 writer that quotes every cell, so no cell or row is ever ambiguous. */
function serializeCsv(rows: string[][], lineEnd: string, trailing: boolean): string {
  const text = rows
    .map((row) => row.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(','))
    .join(lineEnd);
  return trailing ? `${text}${lineEnd}` : text;
}

describe('parseCsv properties', () => {
  it('for every table of cells (within preview limits), parsing its fully quoted serialisation, with or without a trailing line end, yields the same rows', () => {
    expect(MAX_PREVIEW_ROWS).toBeGreaterThan(6);
    expect(MAX_PREVIEW_COLUMNS).toBeGreaterThan(5);
    fc.assert(
      fc.property(rowsArb, lineEndArb, fc.boolean(), (rows, lineEnd, trailing) => {
        const parsed = parseCsv(serializeCsv(rows, lineEnd, trailing));
        expect(parsed.rows).toEqual(rows);
        expect(parsed.truncatedRows).toBe(0);
        expect(parsed.truncatedColumns).toBe(0);
      })
    );
  });
});
