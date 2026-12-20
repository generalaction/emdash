import { describe, expect, it } from 'vitest';
import {
  ancestorPathsFor,
  joinFileTreePath,
  normalizeFileTreePath,
  selectionRange,
} from './file-tree-utils';

describe('file tree selection identity', () => {
  const literal = '/repo/src/a\\plain.ts';
  const nested = '/repo/src/a/plain.ts';

  it('selects either POSIX row independently and both in a range', () => {
    const paths = [nested, literal];
    expect(selectionRange(paths, null, literal)).toEqual([literal]);
    expect(selectionRange(paths, null, nested)).toEqual([nested]);
    expect(selectionRange(paths, literal, nested)).toEqual(paths);
  });

  it('keeps literal backslashes in names and ancestors under POSIX roots', () => {
    expect(joinFileTreePath('/repo/src/', 'a\\plain.ts')).toBe(literal);
    expect(joinFileTreePath('/', 'a\\plain.ts')).toBe('/a\\plain.ts');
    expect(ancestorPathsFor('/repo/src/b\\c/leaf.ts', '/repo')).toEqual([
      '/repo/src',
      '/repo/src/b\\c',
    ]);
    expect(normalizeFileTreePath('/repo//src/A\\plain.ts/')).toBe('/repo/src/A\\plain.ts');
  });

  it.each([
    ['C:\\repo/src', 'C:/repo/src/a/plain.ts'],
    ['\\\\server\\share/src', '//server/share/src/a/plain.ts'],
    ['src', 'src/a/plain.ts'],
  ])('keeps separator folding when joining under %s', (parent, expected) => {
    expect(joinFileTreePath(parent, 'a\\plain.ts')).toBe(expected);
  });
});
