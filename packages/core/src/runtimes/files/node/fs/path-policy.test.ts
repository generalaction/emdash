import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeRoot as makeTempRoot } from '#runtimes/files/node/testing/paths';
import { RootPathPolicy, normalizeRelativePath } from './path-policy';

describe('RootPathPolicy', () => {
  it('normalizes safe relative paths and rejects root escapes and drive paths', () => {
    expect(normalizeRelativePath('src/index.ts')).toEqual({
      success: true,
      data: 'src/index.ts',
    });
    expect(normalizeRelativePath('src/../file')).toEqual({ success: true, data: 'file' });
    expect(normalizeRelativePath('src//file')).toEqual({ success: true, data: 'src/file' });
    for (const invalid of ['/tmp/file', '../file', 'C:relative']) {
      expect(normalizeRelativePath(invalid)).toMatchObject({
        success: false,
        error: { type: 'invalid-path' },
      });
    }
    expect(normalizeRelativePath('src\\file').success).toBe(path.sep !== '\\');
  });

  it('follows external symlinks', async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    await mkdir(path.join(outside, 'target'));
    try {
      await symlink(path.join(outside, 'target'), path.join(root, 'linked'), 'dir');
    } catch {
      return;
    }

    const policy = new RootPathPolicy(root);
    await expect(policy.resolveFollowed('linked')).resolves.toMatchObject({
      success: true,
      data: { realPath: path.join(outside, 'target') },
    });
    expect(policy.resolveEntry('linked')).toMatchObject({ success: true });
  });

  it('allows operating on an outside symlink but rejects entries reached through it', async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    await writeFile(path.join(outside, 'outside.txt'), 'keep');
    try {
      await symlink(outside, path.join(root, 'linked'), 'dir');
    } catch {
      return;
    }

    const policy = new RootPathPolicy(root);
    await expect(policy.resolveExistingEntry('linked')).resolves.toMatchObject({ success: true });
    await expect(policy.resolveExistingEntry('linked/outside.txt')).resolves.toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
  });
});

const makeRoot = () => makeTempRoot('emdash-path-policy-');
