import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { checkoutIdentity } from '#runtimes/git/node/testing/paths';
import { createBoundExec } from '#services/exec/api';
import { GitCheckout } from './git-checkout';

const execFileAsync = promisify(execFile);

const repos: string[] = [];
afterEach(async () => {
  await Promise.all(repos.splice(0).map((repo) => rm(repo, { recursive: true, force: true })));
});

/** A repository with no commits: `a.txt` and `dir/b.txt` are staged, then `a.txt` is edited. */
async function makeUnbornCheckout() {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-git-unborn-unstage-')));
  repos.push(repo);
  const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd: repo })).stdout;
  await git('init', '-b', 'main');
  const checkout = new GitCheckout({
    identity: checkoutIdentity(repo),
    exec: createBoundExec({ file: 'git', cwd: repo, env: { ...process.env, LC_ALL: 'C' } }),
  });
  await mkdir(path.join(repo, 'dir'));
  await writeFile(path.join(repo, 'a.txt'), 'v1\n', 'utf8');
  await writeFile(path.join(repo, 'dir', 'b.txt'), 'b\n', 'utf8');
  await git('add', '-A');
  await writeFile(path.join(repo, 'a.txt'), 'v2\n', 'utf8');
  const stagedFiles = async () => (await git('ls-files', '-z')).split('\0').filter(Boolean);
  return { repo, git, checkout, stagedFiles };
}

describe('unstaging before the first commit', () => {
  it('unstages everything when a staged file was edited again', async () => {
    const { repo, checkout, stagedFiles } = await makeUnbornCheckout();

    expect(await checkout.unstageAll()).toEqual({ success: true, data: undefined });

    await expect(stagedFiles()).resolves.toEqual([]);
    await expect(readFile(path.join(repo, 'a.txt'), 'utf8')).resolves.toBe('v2\n');
    await expect(readFile(path.join(repo, 'dir', 'b.txt'), 'utf8')).resolves.toBe('b\n');
  });

  it('unstages everything when another staged file was deleted', async () => {
    const { repo, checkout, stagedFiles } = await makeUnbornCheckout();
    await rm(path.join(repo, 'dir', 'b.txt'));

    expect(await checkout.unstageAll()).toEqual({ success: true, data: undefined });

    await expect(stagedFiles()).resolves.toEqual([]);
    await expect(readdir(repo)).resolves.toEqual(['.git', 'a.txt', 'dir']);
    await expect(readFile(path.join(repo, 'a.txt'), 'utf8')).resolves.toBe('v2\n');
  });

  it('succeeds with nothing staged', async () => {
    const { checkout, git, stagedFiles } = await makeUnbornCheckout();
    await git('rm', '-r', '-f', '--cached', '.');

    expect(await checkout.unstageAll()).toEqual({ success: true, data: undefined });

    await expect(stagedFiles()).resolves.toEqual([]);
  });

  it('unstages only the named file when it was edited again', async () => {
    const { repo, checkout, stagedFiles } = await makeUnbornCheckout();

    expect(await checkout.unstage(['a.txt'])).toEqual({ success: true, data: undefined });

    await expect(stagedFiles()).resolves.toEqual(['dir/b.txt']);
    await expect(readFile(path.join(repo, 'a.txt'), 'utf8')).resolves.toBe('v2\n');
  });
});
