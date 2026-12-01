import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executePushBranch } from './background-steps';
import { executeCreateWorktree } from './create-worktree';
import { executeDeleteWorktree } from './delete-worktree';
import { createRegistryGitContext } from './git-context';
import { executeUpdateWorktree } from './update-worktree';

// Verify git calls treat branch, ref and remote arguments positionally.

const gitContext = createRegistryGitContext();

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function refExists(repo: string, ref: string): boolean {
  try {
    git(repo, 'show-ref', '--verify', '--quiet', ref);
    return true;
  } catch {
    return false;
  }
}

describe('leading-dash branch, ref and remote arguments', () => {
  let root: string;
  let origin: string;
  let repo: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-branch-args-')));
    origin = path.join(root, 'origin.git');
    repo = path.join(root, 'repo');
    git(root, 'init', '--quiet', '--bare', origin);
    git(root, 'init', '--quiet', '--initial-branch=main', repo);
    await fs.writeFile(path.join(repo, 'README.md'), '# repo\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '--quiet', '-m', 'initial');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '--quiet', 'origin', 'main');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('createWorktree refuses a leading-dash branch before running git', async () => {
    git(repo, 'push', '--quiet', 'origin', 'main:refs/heads/-foo');

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repo,
      worktreePath: path.join(root, 'wt'),
      branch: '-foo',
      baseRef: null,
      gitSetup: { fetchBranch: { remote: 'origin', sourceRef: 'refs/heads/-foo' } },
      onStage: () => {},
    });

    expect(result).toEqual({
      status: 'failed',
      stage: 'inspect',
      message: 'Branch names cannot start with "-"',
    });
    expect(refExists(repo, 'refs/heads/-foo')).toBe(false);
  });

  it('createWorktree refuses a leading-dash base ref before running git', async () => {
    git(repo, 'update-ref', 'refs/heads/-M', 'main');

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repo,
      worktreePath: path.join(root, 'wt'),
      branch: 'new-task',
      baseRef: '-M',
      onStage: () => {},
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'inspect' });
    expect(git(repo, 'branch', '--show-current')).toBe('main');
    expect(refExists(repo, 'refs/heads/new-task')).toBe(false);
  });

  it('fetch-branch passes the remote as a positional argument', async () => {
    git(repo, 'remote', 'add', '--', '-up', origin);

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repo,
      worktreePath: path.join(root, 'wt'),
      branch: 'from-fetch',
      baseRef: null,
      gitSetup: { fetchBranch: { remote: '-up', sourceRef: 'refs/heads/main' } },
      onStage: () => {},
    });

    expect(result).toMatchObject({ status: 'succeeded' });
    expect(git(repo, 'rev-parse', 'from-fetch')).toBe(git(repo, 'rev-parse', 'main'));
  });

  it('updateWorktree passes the remote as a positional argument', async () => {
    const worktreePath = path.join(root, 'wt');
    git(repo, 'worktree', 'add', '--quiet', '-b', 'task', worktreePath, 'main');
    await fs.writeFile(path.join(repo, 'next.txt'), 'next\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '--quiet', '-m', 'next');
    git(repo, 'push', '--quiet', 'origin', 'main');
    git(repo, 'remote', 'add', '--', '-up', origin);

    const result = await executeUpdateWorktree({
      git: gitContext,
      repositoryPath: repo,
      worktreePath,
      remote: '-up',
      sourceRef: 'refs/heads/main',
      isActive: () => false,
    });

    expect(result).toMatchObject({ status: 'updated' });
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'main'));
  });

  it('deleteWorktree deletes a leading-dash branch by name', async () => {
    git(repo, 'branch', 'keep');
    git(repo, 'update-ref', 'refs/heads/-foo', 'main');
    const worktreePath = path.join(root, 'wt');
    git(repo, 'worktree', 'add', '--quiet', '--detach', worktreePath, 'main');

    const result = await executeDeleteWorktree({
      git: gitContext,
      repositoryPath: repo,
      worktreePath,
      deleteBranch: true,
      branchHint: '-foo',
    });

    expect(result).toEqual({ status: 'succeeded' });
    expect(refExists(repo, 'refs/heads/-foo')).toBe(false);
    expect(refExists(repo, 'refs/heads/keep')).toBe(true);
  });

  it('push-branch passes the branch as a positional refspec', async () => {
    git(repo, 'update-ref', 'refs/heads/--dry-run', 'main');

    const outcome = await executePushBranch({
      git: gitContext,
      repositoryPath: repo,
      branch: '--dry-run',
      remote: 'origin',
    });

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(refExists(origin, 'refs/heads/--dry-run')).toBe(true);
  });
});
