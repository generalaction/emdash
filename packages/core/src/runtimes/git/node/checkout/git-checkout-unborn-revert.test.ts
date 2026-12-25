import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import type { CheckoutIdentity } from '#runtimes/git/node/allocation/identity';
import { createBoundExec } from '#services/exec/api';
import { GitCheckout } from './git-checkout';

const execFileAsync = promisify(execFile);

it('reverts a selected file before the first commit', async () => {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-git-unborn-revert-')));
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
  const gitDir = path.join(repo, '.git');
  const checkout = new GitCheckout({
    identity: {
      repositoryId: gitDir,
      objectStoreId: path.join(gitDir, 'objects'),
      checkoutId: JSON.stringify([repo, gitDir]),
      checkoutRoot: repo,
      gitDir,
      gitCommonDir: gitDir,
      objectStoreDir: path.join(gitDir, 'objects'),
    } as CheckoutIdentity,
    exec: createBoundExec({
      file: 'git',
      cwd: repo,
      env: { ...process.env, LC_ALL: 'C' },
    }),
  });

  try {
    await writeFile(path.join(repo, 'selected.txt'), 'staged\n', 'utf8');
    await execFileAsync('git', ['add', 'selected.txt'], { cwd: repo });
    await writeFile(path.join(repo, 'selected.txt'), 'dirty\n', 'utf8');

    const result = await checkout.revert(['selected.txt']);

    expect(result).toEqual({ success: true, data: undefined });
    await expect(readFile(path.join(repo, 'selected.txt'), 'utf8')).resolves.toBe('staged\n');
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
