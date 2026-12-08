import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostRef } from '@emdash/core/primitives/host/api';
import { expect, it, vi } from 'vitest';
import { createPickedFolderGit } from './picked-folder-git';

it.skipIf(process.platform === 'win32')(
  'checks the index and initializes on the selected SSH host without transferring filenames',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'remote-pick-'));
    const folder = join(root, "Kim's app");
    const execScript = vi.fn(async (script: string) => {
      const result = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8' });
      expect(result.stdout).toBe('');
      return { exitCode: result.status!, stdout: result.stdout, stderr: result.stderr };
    });
    const git = createPickedFolderGit(() => 'git', {
      getProxy: (id) => (id === 'box' ? { execScript } : undefined),
    });
    const host = hostRef('remote', 'box');
    try {
      await mkdir(folder);
      await git(host, root, 'init');
      expect(await git(host, folder, 'has-tracked-files')).toBe(false);
      await writeFile(join(folder, 'file'), 'tracked');
      expect(spawnSync('git', ['-C', folder, 'add', '--', 'file']).status).toBe(0);
      expect(await git(host, folder, 'has-tracked-files')).toBe(true);
      await git(host, folder, 'init');
      expect(await git(host, folder, 'has-tracked-files')).toBe(false);
      await expect(git(host, join(root, 'missing'), 'has-tracked-files')).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
