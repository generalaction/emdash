import { execFileSync } from 'node:child_process';
import { mkdtempSync, promises as fs, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  executeDeleteWorktree,
  isCreatedByRegistry,
  leftoverRemovalRefusal,
  replacedWorktreeRefusal,
  type DeleteWorktreeExecution,
} from './delete-worktree';
import { createRegistryGitContext } from './git-context';
import { WorktreeWriteLocks } from './git-schedule';
import { exists, git } from './registry-test-support';

// A `git worktree remove --force` that fails part-way (a busy or unwritable file) has already
// deleted the worktree's admin entry, so the directory stays with a `.git` file git no longer
// resolves. Deleting the record again finishes that removal, and refuses everything else with
// a reason saying what was found. Each refusal below is reached only through its own check.

function canMount(): boolean {
  if (process.platform !== 'linux') return false;
  const probe = mkdtempSync(path.join(os.tmpdir(), 'ws-mount-probe-'));
  try {
    execFileSync('mount', ['-t', 'tmpfs', 'none', probe], { stdio: 'ignore' });
    execFileSync('umount', [probe], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const gitContext = createRegistryGitContext();
let root: string;
let repo: string;
let outside: string;

async function makeRepo(at: string): Promise<string> {
  await fs.mkdir(at, { recursive: true });
  git(at, 'init', '--initial-branch=main');
  await fs.writeFile(path.join(at, 'README.md'), '# repo\n');
  git(at, 'add', '.');
  git(at, 'commit', '-m', 'initial');
  return at;
}

/** A worktree whose admin entry is gone, as `git worktree remove` leaves it on failure. */
async function makeLeftover(repoPath: string, worktreePath: string): Promise<string> {
  const name = path.basename(worktreePath);
  git(repoPath, 'worktree', 'add', '-b', `branch-${name}`, worktreePath, 'main');
  await fs.rm(path.join(repoPath, '.git', 'worktrees', name), { recursive: true });
  await fs.writeFile(path.join(worktreePath, '.env'), 'SECRET=1\n');
  return worktreePath;
}

/** A directory that looks like a leftover of `repoPath` without ever having been one. */
async function fakeLeftover(repoPath: string, worktreePath: string): Promise<string> {
  await fs.mkdir(worktreePath, { recursive: true });
  const gitdir = path.join(repoPath, '.git', 'worktrees', path.basename(worktreePath));
  await fs.writeFile(path.join(worktreePath, '.git'), `gitdir: ${gitdir}\n`);
  return worktreePath;
}

function execution(
  worktreePath: string,
  overrides: Partial<DeleteWorktreeExecution> = {}
): DeleteWorktreeExecution {
  return {
    git: gitContext,
    repositoryPath: repo,
    worktreePath,
    branchToDelete: `branch-${path.basename(worktreePath)}`,
    createdByRegistry: true,
    ...overrides,
  };
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-leftover-')));
  repo = await makeRepo(path.join(root, 'repo'));
  outside = path.join(root, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'keep.txt'), 'keep\n');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('deleting a worktree left behind by a failed removal', () => {
  it('removes it and its branch, unlinking symlinks inside without following them', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    await fs.symlink(outside, path.join(leftover, 'link-out'));
    await fs.symlink(path.join(outside, 'keep.txt'), path.join(leftover, 'file-link-out'));

    expect(await executeDeleteWorktree(execution(leftover))).toEqual({ status: 'succeeded' });

    expect(await exists(leftover)).toBe(false);
    expect(git(repo, 'branch', '--list', 'branch-wt')).toBe('');
    expect(await fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep\n');
  });

  it('accepts a relative gitdir, as git writes with worktree.useRelativePaths', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    await fs.writeFile(path.join(leftover, '.git'), 'gitdir: ../repo/.git/worktrees/wt\n');
    expect(await leftoverRemovalRefusal(execution(leftover))).toBeNull();
  });

  it('refuses a worktree the registry did not create', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    const result = await executeDeleteWorktree(execution(leftover, { createdByRegistry: false }));
    expect(result).toMatchObject({ status: 'failed', class: 'terminal' });
    expect(await exists(path.join(leftover, '.env'))).toBe(true);
  });

  it('counts only records createWorktree finished as created by the registry', () => {
    const created = {
      origin: 'registered',
      creation: { branch: 'b' },
      lastCreateOutcome: { status: 'succeeded' },
    };
    expect(isCreatedByRegistry(created)).toBe(true);
    expect(isCreatedByRegistry({ ...created, origin: 'adopted' })).toBe(false);
    expect(isCreatedByRegistry({ ...created, creation: null })).toBe(false);
    expect(isCreatedByRegistry({ ...created, lastCreateOutcome: { status: 'failed' } })).toBe(
      false
    );
    expect(isCreatedByRegistry({ ...created, lastCreateOutcome: null })).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'returns a failure when the late path check is unreadable',
    async () => {
      const worktree = path.join(root, 'late-path-check');
      git(repo, 'worktree', 'add', '-b', 'late-path-check', worktree, 'main');
      const mode = (await fs.stat(root)).mode & 0o777;
      class UnreadablePathLocks extends WorktreeWriteLocks {
        override async withWriter<T>(key: string, task: () => Promise<T> | T): Promise<T> {
          void key;
          await fs.chmod(root, 0o000);
          try {
            return await task();
          } finally {
            await fs.chmod(root, mode);
          }
        }
      }
      const context = { ...gitContext, locks: new UnreadablePathLocks() };

      await expect(
        executeDeleteWorktree(execution(worktree, { git: context }))
      ).resolves.toMatchObject({
        status: 'failed',
        class: 'transient',
        message: expect.stringContaining('EACCES'),
      });
      expect(await exists(worktree)).toBe(true);
    }
  );
});

describe('a record without an admin name whose path leads through a link', () => {
  async function linkedPool() {
    git(repo, 'worktree', 'add', '-b', 'branch-wt', path.join(root, 'pool', 'wt'), 'main');
    git(repo, 'worktree', 'add', '-b', 'sibling', path.join(root, 'other', 'wt'), 'main');
    return path.join(root, 'pool', 'wt');
  }

  it('refuses a sibling reached through a replaced parent directory', async () => {
    const worktree = await linkedPool();
    await fs.rm(path.join(root, 'pool'), { recursive: true });
    await fs.symlink(path.join(root, 'other'), path.join(root, 'pool'), 'junction');

    expect(
      await executeDeleteWorktree(execution(worktree, { unfinishedBranch: 'branch-wt' }))
    ).toMatchObject({ status: 'failed', class: 'terminal' });
    expect(await exists(path.join(root, 'other', 'wt', 'README.md'))).toBe(true);
  });

  it('removes its own worktree through a linked parent, by recorded path or unfinished branch', async () => {
    const worktree = await linkedPool();
    await fs.rename(path.join(root, 'pool'), path.join(root, 'moved'));
    await fs.symlink(path.join(root, 'moved'), path.join(root, 'pool'), 'junction');
    expect(await replacedWorktreeRefusal(execution(worktree))).toBeNull();

    git(repo, 'worktree', 'repair', path.join(root, 'moved', 'wt'));
    expect(await replacedWorktreeRefusal(execution(worktree))).toContain('a link');
    expect(
      await executeDeleteWorktree(execution(worktree, { unfinishedBranch: 'branch-wt' }))
    ).toEqual({ status: 'succeeded' });
    expect(await exists(path.join(root, 'moved', 'wt'))).toBe(false);
  });
});

describe('a record path replaced by a link to a sibling that took over its branch', () => {
  it.each([undefined, 'branch-wt'])('refuses (unfinished branch %s)', async (unfinishedBranch) => {
    const worktree = path.join(root, 'wt');
    const sibling = path.join(root, 'sibling');
    git(repo, 'worktree', 'add', '-b', 'branch-wt', sibling, 'main');
    await fs.symlink(sibling, worktree, 'junction');

    expect(await executeDeleteWorktree(execution(worktree, { unfinishedBranch }))).toMatchObject({
      status: 'failed',
      class: 'terminal',
    });
    expect(await exists(path.join(sibling, 'README.md'))).toBe(true);
  });
});

describe('leftover refusals', () => {
  const refusal = (target: string, overrides: Partial<DeleteWorktreeExecution> = {}) =>
    leftoverRemovalRefusal(execution(target, overrides));

  it('a path through a symbolic link: the directory itself or an ancestor', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    await fs.symlink(leftover, path.join(root, 'alias'), 'junction');
    await fs.symlink(root, path.join(outside, 'root-alias'), 'junction');
    expect(await refusal(path.join(root, 'alias'))).toBe('its path passes through a symbolic link');
    expect(await refusal(path.join(outside, 'root-alias', 'wt'))).toBe(
      'its path passes through a symbolic link'
    );
  });

  it('the repository, a directory inside it, and one containing it', async () => {
    expect(await refusal(repo)).toBe(`it is the repository ${repo}`);
    const inside = await fakeLeftover(repo, path.join(repo, 'sub', 'wt'));
    expect(await refusal(inside)).toBe(`it is inside the repository ${repo}`);
    const outer = path.join(root, 'outer');
    const inner = await makeRepo(path.join(outer, 'inner'));
    await fakeLeftover(inner, outer);
    expect(await refusal(outer, { repositoryPath: inner })).toBe(
      `it contains the repository ${inner}`
    );
  });

  it('a .git that is a directory or a link, or does not name an admin entry', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    const dotGit = path.join(leftover, '.git');
    const pointer = await fs.readFile(dotGit, 'utf8');
    await fs.rm(dotGit);
    await fs.mkdir(dotGit);
    expect(await refusal(leftover)).toBe('its .git is not a file');
    await fs.rm(dotGit, { recursive: true });
    await fs.writeFile(path.join(outside, 'pointer'), pointer);
    await fs.symlink(path.join(outside, 'pointer'), dotGit);
    expect(await refusal(leftover)).toBe('its .git is not a file');
    await fs.rm(dotGit);
    await fs.writeFile(dotGit, 'not a pointer\n');
    expect(await refusal(leftover)).toBe('its .git file does not name a Git admin entry');
  });

  it("a gitdir that is not this worktree's entry in this repository", async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    const dotGit = path.join(leftover, '.git');
    const other = await makeRepo(path.join(root, 'other'));
    const worktrees = path.join(repo, '.git', 'worktrees');
    for (const gitdir of [
      path.join(other, '.git', 'worktrees', 'wt'),
      path.join(repo, '.git', 'modules', 'wt'),
      path.join(outside, 'worktrees', 'wt'),
      `${worktrees}/a/../wt`,
      `${worktrees}/..`,
    ]) {
      await fs.writeFile(dotGit, `gitdir: ${gitdir}\n`);
      expect(await refusal(leftover)).toMatch(
        /^its \.git file names .*, not this worktree's entry/
      );
    }
    await fs.writeFile(dotGit, `gitdir: ${path.join(worktrees, 'wt')}\n`);
    expect(await refusal(leftover, { gitAdminName: 'another' })).toMatch(
      /not this worktree's entry/
    );
    expect(await refusal(leftover, { gitAdminName: 'wt' })).toBeNull();
  });

  it('an admin entry that still exists', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    const adminEntry = path.join(repo, '.git', 'worktrees', 'wt');
    await fs.mkdir(adminEntry, { recursive: true });
    expect(await refusal(leftover)).toBe(`git still has its admin entry ${adminEntry}`);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an unreadable admin entry refuses removal',
    async () => {
      const leftover = await makeLeftover(repo, path.join(root, 'wt'));
      const adminParent = path.join(repo, '.git', 'worktrees');
      await fs.chmod(adminParent, 0o000);
      try {
        const result = await executeDeleteWorktree(execution(leftover));
        expect(result).toMatchObject({ status: 'failed' });
        expect(result.status === 'failed' && result.message).toContain('could not be checked');
        expect(await exists(leftover)).toBe(true);
      } finally {
        await fs.chmod(adminParent, 0o755);
      }
    }
  );

  it('a worktree git lists that it is, contains or sits inside, also of other repositories', async () => {
    // Listed itself: a live worktree whose .git file was pointed at a missing entry.
    const live = path.join(root, 'live');
    git(repo, 'worktree', 'add', '-b', 'live', live, 'main');
    await fs.writeFile(path.join(live, '.git'), `gitdir: ${repo}/.git/worktrees/gone\n`);
    expect(await refusal(live)).toBe(`it is the worktree ${live}, which git still lists`);

    const container = await fakeLeftover(repo, path.join(root, 'container'));
    git(repo, 'worktree', 'add', '-b', 'nested', path.join(container, 'nested'), 'main');
    expect(await refusal(container)).toBe(
      `it contains the worktree ${path.join(container, 'nested')}, which git still lists`
    );

    const other = await makeRepo(path.join(root, 'other'));
    const otherLive = path.join(root, 'other-live');
    git(other, 'worktree', 'add', '-b', 'other-live', otherLive, 'main');
    const insideOther = await fakeLeftover(repo, path.join(otherLive, 'sub'));
    expect(await refusal(insideOther)).toBeNull();
    expect(await refusal(insideOther, { otherRepositoryPaths: [other] })).toBe(
      `it is inside the worktree ${otherLive}, which git still lists`
    );
  });

  it('skips another registered repository that is no longer a Git repository', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    // A registered repository directory whose .git was removed.
    const gone = path.join(root, 'was-a-repo');
    await fs.mkdir(gone, { recursive: true });
    await fs.writeFile(path.join(gone, 'README.md'), 'left\n');
    expect(await refusal(leftover, { otherRepositoryPaths: [gone] })).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)(
    'names another registered repository whose worktrees cannot be listed',
    async () => {
      const leftover = await makeLeftover(repo, path.join(root, 'wt'));
      const other = await makeRepo(path.join(root, 'other'));
      await fs.chmod(path.join(other, '.git'), 0o000);
      try {
        expect(await refusal(leftover, { otherRepositoryPaths: [other] })).toMatch(
          new RegExp(`^it could not be checked \\(listing the worktrees of ${other} failed: `)
        );
      } finally {
        await fs.chmod(path.join(other, '.git'), 0o755);
      }
    }
  );

  it('another registered workspace it contains or sits inside', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    const registered = path.join(leftover, 'project');
    await fs.mkdir(registered);
    expect(await refusal(leftover, { otherWorkspacePaths: [registered] })).toBe(
      `it contains the registered workspace ${registered}`
    );
  });

  it('a nested repository, submodule or worktree anywhere below it', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    const nestedRepo = path.join(leftover, 'vendor', 'lib');
    await makeRepo(nestedRepo);
    expect(await refusal(leftover)).toBe(
      `it contains a nested Git repository, submodule or worktree at ${path.join(nestedRepo, '.git')}`
    );
    await fs.rm(path.join(leftover, 'vendor'), { recursive: true });
    const submodule = path.join(leftover, 'modules', 'sub');
    await fs.mkdir(submodule, { recursive: true });
    await fs.writeFile(path.join(submodule, '.git'), 'gitdir: ../../.git/modules/sub\n');
    expect(await refusal(leftover)).toBe(
      `it contains a nested Git repository, submodule or worktree at ${path.join(submodule, '.git')}`
    );
    // Below a link is never scanned or deleted: a repository there does not refuse.
    await fs.rm(path.join(leftover, 'modules'), { recursive: true });
    await makeRepo(path.join(outside, 'linked-repo'));
    await fs.symlink(path.join(outside, 'linked-repo'), path.join(leftover, 'linked'), 'junction');
    expect(await refusal(leftover)).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)('a directory it cannot read', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    const locked = path.join(leftover, 'locked');
    await fs.mkdir(path.join(locked, 'inner'), { recursive: true });
    await fs.chmod(locked, 0o000);
    try {
      expect(await refusal(leftover)).toMatch(/^it could not be checked \(.*EACCES/);
    } finally {
      await fs.chmod(locked, 0o755);
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a filesystem error during path validation is a classified failure',
    async () => {
      const locked = path.join(root, 'locked');
      await fs.mkdir(locked);
      await fs.chmod(locked, 0o000);
      try {
        const result = await executeDeleteWorktree(
          execution(path.join(locked, 'worktree'), { worktreePath: path.join(locked, 'worktree') })
        );
        expect(result).toMatchObject({ status: 'failed', class: 'transient' });
      } finally {
        await fs.chmod(locked, 0o755);
      }
    }
  );

  // Needs mount privileges, e.g. `unshare -rm pnpm exec vitest run <this file>`; skipped otherwise.
  it.skipIf(!canMount())('a mount point below it', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    const mounted = path.join(leftover, 'cache');
    await fs.mkdir(mounted);
    execFileSync('mount', ['-t', 'tmpfs', 'none', mounted]);
    try {
      expect(await refusal(leftover)).toBe(`it contains a mount point at ${mounted}`);
    } finally {
      execFileSync('umount', [mounted]);
    }
  });

  it('a tree larger than the scan bound', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    expect(await leftoverRemovalRefusal(execution(leftover), 2)).toBe(
      'it holds more than 2 entries, too many to check'
    );
  });

  it('reports what it found through the delete, and leaves everything in place', async () => {
    const leftover = await makeLeftover(repo, path.join(root, 'wt'));
    await makeRepo(path.join(leftover, 'vendor'));
    const result = await executeDeleteWorktree(execution(leftover));
    expect(result).toMatchObject({ status: 'failed', class: 'terminal' });
    expect(result.status === 'failed' && result.message).toContain(
      `It was not removed: it contains a nested Git repository, submodule or worktree at ${path.join(leftover, 'vendor', '.git')}`
    );
    expect(await exists(path.join(leftover, '.env'))).toBe(true);
    expect(git(repo, 'branch', '--list', 'branch-wt')).not.toBe('');
  });
});
