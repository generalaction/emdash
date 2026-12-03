import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeDeleteWorktree, isLeftoverWorktree } from './delete-worktree';
import { createRegistryGitContext } from './git-context';

// A `git worktree remove --force` that fails part-way (a busy or unwritable file) has already
// deleted the worktree's admin entry, so the directory stays with a `.git` file git no longer
// resolves. Deleting the record again finishes that removal, and refuses everything else.

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

async function exists(target: string): Promise<boolean> {
  return fs.lstat(target).then(
    () => true,
    () => false
  );
}

describe('deleting a worktree left behind by a failed removal', () => {
  const gitContext = createRegistryGitContext();
  let root: string;
  let repo: string;
  let leftover: string;
  let outside: string;

  async function makeRepo(name: string): Promise<string> {
    const repoPath = path.join(root, name);
    await fs.mkdir(repoPath);
    git(repoPath, 'init', '--initial-branch=main');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# repo\n');
    git(repoPath, 'add', '.');
    git(repoPath, 'commit', '-m', 'initial');
    return repoPath;
  }

  /** A worktree whose admin entry is gone, as `git worktree remove` leaves it on failure. */
  async function makeLeftover(repoPath: string, name: string): Promise<string> {
    const worktreePath = path.join(root, name);
    git(repoPath, 'worktree', 'add', '-b', `branch-${name}`, worktreePath, 'main');
    await fs.rm(path.join(repoPath, '.git', 'worktrees', name), { recursive: true });
    await fs.writeFile(path.join(worktreePath, '.env'), 'SECRET=1\n');
    return worktreePath;
  }

  function remove(worktreePath: string, options: { createdByRegistry?: boolean } = {}) {
    return executeDeleteWorktree({
      git: gitContext,
      repositoryPath: repo,
      worktreePath,
      deleteBranch: true,
      branchHint: `branch-${path.basename(worktreePath)}`,
      createdByRegistry: options.createdByRegistry ?? true,
    });
  }

  const leftoverCheck = (worktreePath: string, repositoryPath = repo) =>
    isLeftoverWorktree(gitContext.exec(repositoryPath), repositoryPath, worktreePath);

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-leftover-')));
    repo = await makeRepo('repo');
    leftover = await makeLeftover(repo, 'wt');
    outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'keep.txt'), 'keep\n');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('removes the directory and the branch of a worktree the registry created', async () => {
    await fs.symlink(outside, path.join(leftover, 'link-out'));

    expect(await remove(leftover)).toEqual({ status: 'succeeded' });

    expect(await exists(leftover)).toBe(false);
    expect(git(repo, 'branch', '--list', 'branch-wt')).toBe('');
    // A symlink inside is removed as a link; its target is never followed.
    expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep\n');
  });

  it('refuses a worktree the registry did not create (adopted or registered)', async () => {
    expect(await remove(leftover, { createdByRegistry: false })).toMatchObject({
      status: 'failed',
      class: 'terminal',
    });
    expect(await exists(path.join(leftover, '.env'))).toBe(true);
  });

  it('refuses the repository root, a plain directory and a live foreign worktree', async () => {
    const plain = path.join(root, 'plain');
    await fs.mkdir(plain);
    const other = await makeRepo('other');
    const foreign = path.join(root, 'foreign');
    git(other, 'worktree', 'add', '-b', 'foreign', foreign, 'main');

    for (const target of [repo, plain, foreign]) {
      expect(await remove(target)).toMatchObject({ status: 'failed', class: 'terminal' });
    }
    expect(await exists(path.join(repo, 'README.md'))).toBe(true);
    expect(await exists(plain)).toBe(true);
    expect(await exists(path.join(foreign, 'README.md'))).toBe(true);
  });

  it('refuses a leftover of another repository', async () => {
    const other = await makeRepo('other');
    const otherLeftover = await makeLeftover(other, 'other-wt');

    expect(await leftoverCheck(otherLeftover)).toBe(false);
    expect(await remove(otherLeftover)).toMatchObject({ status: 'failed', class: 'terminal' });
    expect(await exists(path.join(otherLeftover, '.env'))).toBe(true);
  });

  it('refuses a path that is a symlink to the leftover', async () => {
    const alias = path.join(root, 'alias');
    await fs.symlink(leftover, alias);

    expect(await leftoverCheck(alias)).toBe(false);
    expect(await remove(alias)).toMatchObject({ status: 'failed', class: 'terminal' });
    expect(await exists(path.join(leftover, '.env'))).toBe(true);
  });

  it('refuses when .git is a symlink, a directory, or names something other than an admin entry', async () => {
    const dotGit = path.join(leftover, '.git');
    const pointer = await fs.readFile(dotGit, 'utf8');
    const variants: Array<() => Promise<void>> = [
      async () => {
        await fs.writeFile(path.join(outside, 'pointer'), pointer);
        await fs.symlink(path.join(outside, 'pointer'), dotGit);
      },
      () => fs.mkdir(dotGit),
      () => fs.writeFile(dotGit, `gitdir: ${path.join(repo, '.git', 'modules', 'wt')}\n`),
      () => fs.writeFile(dotGit, `gitdir: ${path.join(outside, 'worktrees', 'wt')}\n`),
      () => fs.writeFile(dotGit, 'not a pointer\n'),
    ];
    for (const variant of variants) {
      await fs.rm(dotGit, { recursive: true, force: true });
      await variant();
      expect(await leftoverCheck(leftover)).toBe(false);
    }
    await fs.rm(dotGit, { recursive: true, force: true });
    await fs.writeFile(dotGit, pointer);
    expect(await leftoverCheck(leftover)).toBe(true);
  });

  it('refuses while the admin entry exists or git still lists the directory', async () => {
    const adminEntry = path.join(repo, '.git', 'worktrees', 'wt');
    await fs.mkdir(adminEntry, { recursive: true });
    expect(await leftoverCheck(leftover)).toBe(false);
    await fs.rm(adminEntry, { recursive: true });

    // A live worktree whose .git file was pointed at a missing entry: still listed by git.
    const live = path.join(root, 'live');
    git(repo, 'worktree', 'add', '-b', 'live', live, 'main');
    await fs.writeFile(
      path.join(live, '.git'),
      `gitdir: ${path.join(repo, '.git', 'worktrees', 'gone')}\n`
    );
    expect(await leftoverCheck(live)).toBe(false);
  });
});
