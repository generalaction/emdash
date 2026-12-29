import { describe, expect, it } from 'vitest';
import { normalizeBranchPrefix } from './branch-prefix';

describe('normalizeBranchPrefix', () => {
  it('strips trailing slashes', () => {
    expect(normalizeBranchPrefix('emdash/')).toBe('emdash');
    expect(normalizeBranchPrefix('emdash///')).toBe('emdash');
  });

  it('strips leading slashes', () => {
    expect(normalizeBranchPrefix('/emdash')).toBe('emdash');
    expect(normalizeBranchPrefix('///emdash')).toBe('emdash');
    expect(normalizeBranchPrefix('/team/emdash/')).toBe('team/emdash');
  });

  it('trims whitespace', () => {
    expect(normalizeBranchPrefix('  emdash/  ')).toBe('emdash');
  });

  it.each([
    ['/ /', ''],
    ['/\t/', ''],
    ['/ \n /', ''],
    [' /  / ', ''],
    ['/ / / / / /', ''],
    ['/ foo /', 'foo'],
    [' / team/emdash / ', 'team/emdash'],
    ['/ / / foo / / /', 'foo'],
    ['\u00a0/\u3000foo\ufeff/\u2028', 'foo'],
  ])('strips interleaved whitespace and slashes from %j', (prefix, expected) => {
    expect(normalizeBranchPrefix(prefix)).toBe(expected);
  });

  it('preserves internal slashes and whitespace', () => {
    expect(normalizeBranchPrefix('team/emdash')).toBe('team/emdash');
    expect(normalizeBranchPrefix('/ a / b //c /')).toBe('a / b //c');
  });

  it('leaves valid prefixes unchanged', () => {
    expect(normalizeBranchPrefix('emdash')).toBe('emdash');
    expect(normalizeBranchPrefix('')).toBe('');
  });
});
