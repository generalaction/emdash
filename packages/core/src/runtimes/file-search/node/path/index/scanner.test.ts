import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SEARCH_EXCLUDE, ExclusionPolicy } from '#primitives/exclusion-policy/api';
import { ROOT_RELATIVE_PATH } from '#primitives/path/api';
import {
  createTempRoots,
  relativePath as relative,
  tempDirectoryIgnoresLetterCase,
} from '../../testing/paths';
import { NodePathScanner } from './scanner';

const createRoot = createTempRoots('emdash-file-search-scanner-');
const ignoresLetterCase = tempDirectoryIgnoresLetterCase();

describe('NodePathScanner', () => {
  it('scans files and directories while pruning excluded segments', async () => {
    const root = await createRoot();
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src', 'index.ts'), 'export {}');
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}');

    expect(await scan(root, ROOT_RELATIVE_PATH)).toEqual([
      { path: 'src', kind: 'directory' },
      { path: 'src/index.ts', kind: 'file' },
    ]);
    expect(await scan(root, relative('src'))).toEqual([
      { path: 'src', kind: 'directory' },
      { path: 'src/index.ts', kind: 'file' },
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'indexes safe symlink targets but never traverses directory symlinks or root escapes',
    async () => {
      const parent = await createRoot();
      const root = path.join(parent, 'workspace');
      const outside = path.join(parent, 'outside');
      await mkdir(path.join(root, 'real-dir'), { recursive: true });
      await mkdir(outside);
      await writeFile(path.join(root, 'real-file.ts'), 'inside');
      await writeFile(path.join(root, 'real-dir', 'child.ts'), 'inside');
      await writeFile(path.join(outside, 'secret.ts'), 'outside');
      await symlink('real-file.ts', path.join(root, 'file-link'));
      await symlink('real-dir', path.join(root, 'directory-link'));
      await symlink(outside, path.join(root, 'outside-link'));
      await symlink('missing', path.join(root, 'broken-link'));

      expect(await scan(root, ROOT_RELATIVE_PATH)).toEqual([
        { path: 'directory-link', kind: 'directory' },
        { path: 'file-link', kind: 'file' },
        { path: 'real-dir', kind: 'directory' },
        { path: 'real-dir/child.ts', kind: 'file' },
        { path: 'real-file.ts', kind: 'file' },
      ]);
      expect(await scan(root, relative('directory-link/child.ts'))).toEqual([]);
    }
  );

  it.runIf(ignoresLetterCase)(
    'spells a renamed folder and file as the disk stores them, whichever name is scanned',
    async () => {
      const root = await createRoot();
      await mkdir(path.join(root, 'src', 'Foo', 'Bar'), { recursive: true });
      await writeFile(path.join(root, 'src', 'Foo', 'Bar', 'a.ts'), 'a');
      await writeFile(path.join(root, 'Readme.md'), 'readme');
      await rename(path.join(root, 'src', 'Foo'), path.join(root, 'src', 'foo'));
      await rename(path.join(root, 'Readme.md'), path.join(root, 'README.md'));

      const folder = [
        { path: 'src/foo', kind: 'directory' },
        { path: 'src/foo/Bar', kind: 'directory' },
        { path: 'src/foo/Bar/a.ts', kind: 'file' },
      ];
      expect(await scan(root, relative('src/Foo'))).toEqual(folder);
      expect(await scan(root, relative('src/foo'))).toEqual(folder);
      expect(await scan(root, relative('SRC/FOO/bar/A.ts'))).toEqual([
        { path: 'src/foo/Bar/a.ts', kind: 'file' },
      ]);
      expect(await scan(root, relative('Readme.md'))).toEqual([
        { path: 'README.md', kind: 'file' },
      ]);
    }
  );

  it.runIf(ignoresLetterCase && process.platform !== 'win32')(
    'spells a renamed symlink as the disk stores it',
    async () => {
      const root = await createRoot();
      await writeFile(path.join(root, 'target.ts'), 'target');
      await symlink('target.ts', path.join(root, 'Link'));
      await rename(path.join(root, 'Link'), path.join(root, 'link'));

      expect(await scan(root, relative('Link'))).toEqual([{ path: 'link', kind: 'file' }]);
      expect(await scan(root, relative('link'))).toEqual([{ path: 'link', kind: 'file' }]);
    }
  );

  it.skipIf(ignoresLetterCase)('keeps entries that differ only in letter case apart', async () => {
    const root = await createRoot();
    await mkdir(path.join(root, 'Foo'));
    await mkdir(path.join(root, 'foo'));
    await writeFile(path.join(root, 'Foo', 'a.ts'), 'a');
    await writeFile(path.join(root, 'foo', 'b.ts'), 'b');

    expect(await scan(root, relative('Foo'))).toEqual([
      { path: 'Foo', kind: 'directory' },
      { path: 'Foo/a.ts', kind: 'file' },
    ]);
    expect(await scan(root, relative('foo'))).toEqual([
      { path: 'foo', kind: 'directory' },
      { path: 'foo/b.ts', kind: 'file' },
    ]);
    expect(await scan(root, relative('FOO'))).toEqual([]);
  });
});

async function scan(root: string, relativeRoot: ReturnType<typeof relative>) {
  const entries = [];
  const scanner = new NodePathScanner();
  for await (const entry of scanner.scan(root, relativeRoot, {
    signal: new AbortController().signal,
    exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
  })) {
    entries.push(entry);
  }
  return entries.sort((left, right) => left.path.localeCompare(right.path));
}
