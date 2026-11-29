import { describe, expect, it } from 'vitest';
import { GitLogParseError } from '#runtimes/git/node/checkout/errors';
import { parseLogRecords } from './log';

const hash = 'a'.repeat(40);

function record(fields: string[], terminated = true): string {
  const output = fields.join('\0');
  return terminated ? `${output}\0` : output;
}

describe('parseLogRecords', () => {
  it('accepts empty output', () => {
    expect(parseLogRecords('', new Set())).toEqual([]);
  });

  it('rejects a field count that is not a multiple of the record size', () => {
    expect(() => parseLogRecords(`${hash}\0`, new Set())).toThrow(GitLogParseError);
  });

  it('rejects an unterminated record even when the last decoration is empty', () => {
    expect(() =>
      parseLogRecords(record([hash, '', 'subject', '', 'author', '1', ''], false), new Set())
    ).toThrow(GitLogParseError);
  });

  it('keeps an empty final decoration field in a terminated record', () => {
    expect(
      parseLogRecords(record([hash, '', 'subject', '', 'author', '1', '']), new Set())
    ).toMatchObject([{ hash, subject: 'subject', tags: [] }]);
  });

  it('rejects malformed commit hashes', () => {
    expect(() =>
      parseLogRecords(record(['bad', '', 'subject', '', 'author', '1', '']), new Set())
    ).toThrow("invalid commit hash 'bad'");
  });

  it('rejects malformed parent hashes', () => {
    expect(() =>
      parseLogRecords(record([hash, 'not-a-hash', 'subject', '', 'author', '1', '']), new Set())
    ).toThrow('invalid parent hash in commit');
  });

  it('rejects non-numeric author dates', () => {
    expect(() =>
      parseLogRecords(record([hash, '', 'subject', '', 'author', '12partial', '']), new Set())
    ).toThrow("invalid author date '12partial'");
  });

  it('accepts negative numeric author dates', () => {
    expect(
      parseLogRecords(record([hash, '', 'subject', '', 'author', '-1', '']), new Set())
    ).toEqual([expect.objectContaining({ date: -1000 })]);
  });
});
