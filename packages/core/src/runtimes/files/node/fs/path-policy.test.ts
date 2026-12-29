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

  it.each([
    './C:',
    './C:relative',
    './C:/Windows/win.ini',
    'a/../C:',
    'a/../C:/foo',
    'a/../C:relative',
    'a/b/../../D:foo',
    './\\\\server\\share',
  ])('rejects %j, whose root prefix appears only once dot segments are resolved', (input) => {
    const rejected = { success: false, error: { type: 'invalid-path', path: input } };
    expect(normalizeRelativePath(input)).toMatchObject(rejected);
    expect(new RootPathPolicy(path.resolve('workspace')).resolveEntry(input)).toMatchObject(
      rejected
    );
  });

  it('keeps colons that are not a drive prefix', () => {
    for (const name of [
      'foo/bar:baz.txt',
      'foo:bar',
      'sub/C:file.txt',
      '2026-12-29T01:00:00.log',
    ]) {
      expect(normalizeRelativePath(name)).toEqual({ success: true, data: name });
    }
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
