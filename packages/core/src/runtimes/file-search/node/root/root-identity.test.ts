import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hostAbsolutePathFromNative } from '../native-paths';
import { createTempRoots } from '../testing/paths';
import { NodeFileSearchRootResolver } from './root-identity';

const createRoot = createTempRoots('emdash-file-search-root-');

describe('NodeFileSearchRootResolver', () => {
  it('returns one canonical Wire and native identity for a directory', async () => {
    const rootPath = await createRoot();
    const resolver = new NodeFileSearchRootResolver();
    const root = hostAbsolutePathFromNative(rootPath);

    expect(await resolver.resolve(root)).toEqual({
      success: true,
      data: {
        rootKey: resolver.comparisonKey(root),
        rootPath: await realpath(rootPath),
      },
    });
  });

  it('distinguishes missing roots and files from directories', async () => {
    const rootPath = await createRoot();
    const filePath = path.join(rootPath, 'file.txt');
    await writeFile(filePath, 'content');
    const resolver = new NodeFileSearchRootResolver();

    expect(
      await resolver.resolve(hostAbsolutePathFromNative(path.join(rootPath, 'missing')))
    ).toMatchObject({
      success: false,
      error: { type: 'root-unavailable', reason: 'not-found' },
    });
    expect(await resolver.resolve(hostAbsolutePathFromNative(filePath))).toMatchObject({
      success: false,
      error: { type: 'root-unavailable', reason: 'not-a-directory' },
    });
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a symlink alias instead of creating a second durable root identity',
    async () => {
      const parent = await createRoot();
      const target = path.join(parent, 'target');
      const alias = path.join(parent, 'alias');
      await mkdir(target);
      await symlink(target, alias);
      const resolver = new NodeFileSearchRootResolver();
      const aliasRoot = hostAbsolutePathFromNative(alias);
      const resolved = await resolver.resolve(aliasRoot);
      expect(resolved).toMatchObject({
        success: false,
        error: { type: 'root-unavailable', reason: 'invalid-path' },
      });
    }
  );
});
