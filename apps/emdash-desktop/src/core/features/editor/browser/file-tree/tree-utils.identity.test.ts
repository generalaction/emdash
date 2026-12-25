import { normalizeFileTreePath } from '@emdash/ui/react/components';
import { describe, expect, it } from 'vitest';
import { toRenderableFileNode } from '@core/features/editor/api/browser/file-tree/tree-utils';

describe('listed file identity', () => {
  it.each(['/', '/repo', '/work\\space'])('keeps POSIX names below %s', (root) => {
    const src = root === '/' ? '/src' : root + '/src';
    const file = (path: string, name: string) =>
      toRenderableFileNode({ path, name, entry: { kind: 'file' } }, root);

    expect(file('src/a\\plain.ts', 'a\\plain.ts')).toMatchObject({
      id: 'src/a\\plain.ts',
      path: src + '/a\\plain.ts',
      parentPath: src,
    });
    expect(file('src/a/plain.ts', 'plain.ts').path).toBe(src + '/a/plain.ts');
    expect(file('src/b\\c/.hidden', '.hidden')).toMatchObject({
      parentPath: src + '/b\\c',
      path: src + '/b\\c/.hidden',
      isHidden: true,
    });
  });

  it.each([
    ['src\\components//button.tsx/', 'src/components/button.tsx'],
    ['D:\\repo/src\\index.ts', 'D:/repo/src/index.ts'],
    ['//server/share\\src/main.ts', '//server/share/src/main.ts'],
  ])('keeps separator folding for %s', (input, expected) => {
    expect(normalizeFileTreePath(input)).toBe(expected);
  });
});
