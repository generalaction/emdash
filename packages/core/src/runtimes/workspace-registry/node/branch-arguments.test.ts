import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeFetchRefs, executePushBranch } from './background-steps';
import { executeCreateWorktree } from './create-worktree';
import { executeDeleteWorktree } from './delete-worktree';
import { createRegistryGitContext, type RegistryGitContext } from './git-context';
import { observeWorkspaceGitRefs } from './scan/observe-git';
import { executeUpdateWorktree } from './update-worktree';

// Verify git calls treat branch, ref and remote arguments positionally.

const gitContext = createRegistryGitContext();

/** The real git context, recording the arguments of every buffered git call. */
function recordingGitContext(calls: string[][]): RegistryGitContext {
  return {
    ...gitContext,
    exec(cwd, options) {
      const bound = gitContext.exec(cwd, options);
      return {
        ...bound,
        exec: (args, execOptions) => {
          calls.push(args);
          return bound.exec(args, execOptions);
        },
      };
    },
  };
}

function fetchCalls(calls: string[][]): string[][] {
  return calls.filter((args) => args[0] === 'fetch');
}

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
      createdByRegistry: true,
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

  it('fetch-refs passes flags first and the remote as a positional argument', async () => {
    git(repo, 'remote', 'rename', 'origin', 'upstream');
    const calls: string[][] = [];

    const outcome = await executeFetchRefs({
      git: recordingGitContext(calls),
      repositoryPath: repo,
      baseRef: 'upstream/main',
    });

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(fetchCalls(calls)).toEqual([
      [
        'fetch',
        '--prune',
        '--no-write-fetch-head',
        '--no-auto-maintenance',
        '--end-of-options',
        'upstream',
      ],
    ]);
  });

  it('fetch-refs skips a configured remote whose name starts with "-"', async () => {
    git(repo, 'remote', 'rename', 'origin', 'upstream');
    git(repo, 'remote', 'add', '--', '-up', origin);
    const calls: string[][] = [];

    const outcome = await executeFetchRefs({
      git: recordingGitContext(calls),
      repositoryPath: repo,
      baseRef: 'main',
    });

    // `git remote` lists "-up" first; the fetch uses the next remote instead.
    expect(outcome).toEqual({ status: 'succeeded' });
    expect(fetchCalls(calls).map((args) => args.at(-1))).toEqual(['upstream']);
    expect(refExists(repo, 'refs/remotes/-up/main')).toBe(false);
  });

  it('fetch-refs is skipped when the only remote name starts with "-"', async () => {
    git(repo, 'remote', 'remove', 'origin');
    git(repo, 'remote', 'add', '--', '-up', origin);
    const calls: string[][] = [];

    const outcome = await executeFetchRefs({
      git: recordingGitContext(calls),
      repositoryPath: repo,
      baseRef: '-up/main',
    });

    expect(outcome).toEqual({ status: 'skipped', reason: 'Repository has no remotes' });
    expect(fetchCalls(calls)).toEqual([]);
  });

  it('fetch-base passes flags first and the remote and refspec as positional arguments', async () => {
    git(repo, 'push', '--quiet', 'origin', 'main:refs/heads/feature');
    git(repo, 'update-ref', '-d', 'refs/remotes/origin/feature');
    const calls: string[][] = [];

    const result = await executeCreateWorktree({
      git: recordingGitContext(calls),
      repositoryPath: repo,
      worktreePath: path.join(root, 'wt'),
      branch: 'from-base',
      baseRef: 'origin/feature',
      onStage: () => {},
    });

    expect(result).toMatchObject({ status: 'succeeded' });
    expect(fetchCalls(calls)).toEqual([
      [
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--no-auto-maintenance',
        '--end-of-options',
        'origin',
        '+refs/heads/feature:refs/remotes/origin/feature',
      ],
    ]);
  });

  it('push-branch without a recorded remote skips a remote whose name starts with "-"', async () => {
    const mirror = path.join(root, 'mirror.git');
    git(root, 'init', '--quiet', '--bare', mirror);
    git(repo, 'remote', 'rename', 'origin', 'upstream');
    git(repo, 'remote', 'add', '--', '-up', mirror);
    git(repo, 'branch', 'task');

    const outcome = await executePushBranch({
      git: gitContext,
      repositoryPath: repo,
      branch: 'task',
    });

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(refExists(origin, 'refs/heads/task')).toBe(true);
    expect(refExists(mirror, 'refs/heads/task')).toBe(false);
  });

  it('push-branch without a recorded remote fails when the only remote name starts with "-"', async () => {
    git(repo, 'remote', 'remove', 'origin');
    git(repo, 'remote', 'add', '--', '-up', origin);
    git(repo, 'branch', 'task');

    const outcome = await executePushBranch({
      git: gitContext,
      repositoryPath: repo,
      branch: 'task',
    });

    expect(outcome).toEqual({ status: 'failed', message: 'Repository has no remote to push to' });
    expect(refExists(origin, 'refs/heads/task')).toBe(false);
  });

  it('a scan reads the upstream URL with the remote as a positional argument', async () => {
    git(repo, 'branch', '--set-upstream-to=origin/main', 'main');
    const calls: string[][] = [];

    const observed = await observeWorkspaceGitRefs(recordingGitContext(calls), repo, null);

    expect(observed?.upstream).toEqual({
      remote: 'origin',
      mergeRef: 'refs/heads/main',
      remoteUrl: origin,
    });
    expect(calls.filter((args) => args[0] === 'remote')).toEqual([
      ['remote', 'get-url', '--end-of-options', 'origin'],
    ]);
  });

  it('a scan does not pass an upstream remote whose name starts with "-" to git', async () => {
    git(repo, 'remote', 'add', '--', '-up', origin);
    git(repo, 'config', 'branch.main.remote', '-up');
    git(repo, 'config', 'branch.main.merge', 'refs/heads/main');
    const calls: string[][] = [];

    const observed = await observeWorkspaceGitRefs(recordingGitContext(calls), repo, null);

    expect(observed?.upstream).toEqual({
      remote: '-up',
      mergeRef: 'refs/heads/main',
      remoteUrl: null,
    });
    expect(calls.some((args) => args.includes('-up'))).toBe(false);
  });
});
