import { describe, expect, it } from 'vitest';
import { parseCsv } from './csv-parser';

describe('parseCsv', () => {
  it('parses simple comma-separated rows', () => {
    expect(parseCsv('id,name\n1,Ada\n2,Grace').rows).toEqual([
      ['id', 'name'],
      ['1', 'Ada'],
      ['2', 'Grace'],
    ]);
  });

  it('handles quoted commas, escaped quotes, and quoted newlines', () => {
    expect(parseCsv('id,note\n1,"hello, world"\n2,"said ""hi"""\n3,"multi\nline"').rows).toEqual([
      ['id', 'note'],
      ['1', 'hello, world'],
      ['2', 'said "hi"'],
      ['3', 'multi\nline'],
    ]);
  });

  it('keeps quotes in the middle of an unquoted field literal', () => {
    expect(parseCsv('size,note\n12",large\n13",small').rows).toEqual([
      ['size', 'note'],
      ['12"', 'large'],
      ['13"', 'small'],
    ]);
    expect(parseCsv('note,count\nsay "hi",2').rows).toEqual([
      ['note', 'count'],
      ['say "hi"', '2'],
    ]);
  });

  it('still opens a quoted field after leading spaces or a tab', () => {
    expect(parseCsv('a, "b,c",\t"d,e"').rows).toEqual([['a', ' b,c', '\td,e']]);
  });

  it('ignores a byte order mark before the first field', () => {
    expect(parseCsv('\uFEFF"name,first",note').rows).toEqual([['name,first', 'note']]);
    expect(parseCsv('\uFEFFid,name').rows).toEqual([['id', 'name']]);
  });

  it('handles CRLF line endings', () => {
    expect(parseCsv('id,name\r\n1,Ada\r\n').rows).toEqual([
      ['id', 'name'],
      ['1', 'Ada'],
    ]);
  });

  it('keeps an empty quoted field when the record ends at EOF', () => {
    expect(parseCsv('name\n""').rows).toEqual([['name'], ['']]);
    expect(parseCsv('name\r\n""').rows).toEqual([['name'], ['']]);
    expect(parseCsv('""').rows).toEqual([['']]);
    expect(parseCsv('""\n""').rows).toEqual([[''], ['']]);
    expect(parseCsv('a,""').rows).toEqual([['a', '']]);
    expect(parseCsv('"",""').rows).toEqual([['', '']]);
  });

  it('does not invent a row after a record that already ended', () => {
    expect(parseCsv('').rows).toEqual([]);
    expect(parseCsv('name\n').rows).toEqual([['name']]);
    expect(parseCsv('name\r\n').rows).toEqual([['name']]);
    expect(parseCsv('""\n').rows).toEqual([['']]);
    expect(parseCsv('name\n""\n').rows).toEqual([['name'], ['']]);
  });
});
