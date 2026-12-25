import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hostAbsolutePathFromNative } from '../native-paths';
import { relativePath as relative, createTempRoots } from '../testing/paths';
import { resolveContentScope } from './content-scope';

const createRoot = createTempRoots('emdash-content-scope-');

describe('resolveContentScope', () => {
  it('resolves a portable relative directory beneath the canonical root', async () => {
    const rootPath = await createRoot();
    await mkdir(path.join(rootPath, 'src', 'nested'), { recursive: true });
    const root = hostAbsolutePathFromNative(rootPath);

    await expect(
      resolveContentScope(rootPath, { root, query: 'term', under: relative('src/nested') })
    ).resolves.toEqual({
      success: true,
      data: { rootPath, searchPath: path.join(rootPath, 'src', 'nested') },
    });
  });

  it('returns typed availability errors for missing and non-directory scopes', async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'file.txt'), 'content');
    const root = hostAbsolutePathFromNative(rootPath);

    await expect(
      resolveContentScope(rootPath, { root, query: 'term', under: relative('missing') })
    ).resolves.toMatchObject({
      success: false,
      error: { type: 'root-unavailable', reason: 'not-found' },
    });
    await expect(
      resolveContentScope(rootPath, { root, query: 'term', under: relative('file.txt') })
    ).resolves.toMatchObject({
      success: false,
      error: { type: 'root-unavailable', reason: 'not-a-directory' },
    });
  });

  it.skipIf(process.platform === 'win32')(
    'rejects directory symlinks even when their target remains inside the root',
    async () => {
      const rootPath = await createRoot();
      await mkdir(path.join(rootPath, 'real'));
      await symlink('real', path.join(rootPath, 'alias'));
      const root = hostAbsolutePathFromNative(rootPath);

      await expect(
        resolveContentScope(rootPath, { root, query: 'term', under: relative('alias') })
      ).resolves.toMatchObject({
        success: false,
        error: { type: 'root-unavailable', reason: 'invalid-path' },
      });
    }
  );
});
