import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeCreateWorktree } from './create-worktree';
import { createRegistryGitContext, type RegistryGitContext } from './git-context';

// Unit tests for the foreground pipeline's resolve-base stage (spec:
// workspace-activation-speed): creation never fetches when the base ref resolves
// locally; an unresolvable remote-shaped ref triggers exactly one targeted fetch.

const gitContext = createRegistryGitContext();

const validatePathOverride = vi.hoisted(() => ({
  current: undefined as
    | ((
        options: Parameters<typeof import('./worktree-path-safety').validateWorktreePath>[0]
      ) => ReturnType<typeof import('./worktree-path-safety').validateWorktreePath>)
    | undefined,
}));
vi.mock('./worktree-path-safety', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./worktree-path-safety')>();
  return {
    ...actual,
    validateWorktreePath: (options: Parameters<typeof actual.validateWorktreePath>[0]) =>
      validatePathOverride.current?.(options) ?? actual.validateWorktreePath(options),
  };
});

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

function gitConfigOrEmpty(cwd: string, ...args: string[]): string {
  try {
    return git(cwd, 'config', ...args);
  } catch (error) {
    if ((error as { status?: number }).status === 1) return '';
    throw error;
  }
}

async function makeRepo(root: string, name: string): Promise<string> {
  const repoPath = path.join(root, name);
  await fs.mkdir(repoPath, { recursive: true });
  git(repoPath, 'init', '--initial-branch=main');
  await fs.writeFile(path.join(repoPath, 'README.md'), `# ${name}\n`);
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '-m', 'initial');
  return repoPath;
}

function contextWithGitHook(
  repositoryPath: string,
  hook: (args: string[]) => Promise<void> | void
): RegistryGitContext {
  const context = createRegistryGitContext();
  return {
    ...context,
    exec: (cwd, options) => {
      const inner = context.exec(cwd, options);
      return {
        ...inner,
        exec: async (args, execOptions) => {
          if (cwd === repositoryPath) await hook(args);
          return inner.exec(args, execOptions);
        },
      };
    },
  };
}

/**
 * Seeds a bare "remote" carrying a PR-style ref (refs/pull/7/head) whose commit is not
 * on main, plus main itself. Returns the remote path and the PR head's OID.
 */
async function makePrRemote(
  root: string,
  name: string
): Promise<{ originPath: string; prHeadOid: string }> {
  const seed = await makeRepo(root, `${name}-seed`);
  git(seed, 'checkout', '-b', 'pr-source');
  await fs.writeFile(path.join(seed, 'pr-change.txt'), 'from the PR\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'pr change');
  const prHeadOid = git(seed, 'rev-parse', 'HEAD');
  const originPath = path.join(root, `${name}.git`);
  git(root, 'init', '--bare', originPath);
  git(seed, 'push', originPath, 'main', 'HEAD:refs/pull/7/head');
  return { originPath, prHeadOid };
}

describe('executeCreateWorktree resolve-base', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-create-')));
  });

  afterEach(async () => {
    validatePathOverride.current = undefined;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('creates from a locally resolvable ref with zero network (unreachable remote)', async () => {
    const repoPath = await makeRepo(root, 'repo');
    // A remote that would hang or fail: resolve-base must never touch it.
    git(repoPath, 'remote', 'add', 'origin', path.join(root, 'missing.git'));

    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'local-wt'),
      branch: 'feature/local',
      baseRef: 'main',
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({ status: 'succeeded', createdWorktree: true });
    expect(stages).toEqual(['inspect', 'resolve-base', 'add-worktree', 'verify']);
  });

  it('creates a worktree at a path containing spaces and non-ASCII characters', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const worktreePath = path.join(root, 'feature with spaces café 作業');

    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      branch: 'feature/unicode',
      baseRef: 'main',
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({
      status: 'succeeded',
      finalPath: await fs.realpath(worktreePath),
      createdWorktree: true,
    });
    expect(git(worktreePath, 'branch', '--show-current')).toBe('feature/unicode');
    expect(stages).toEqual(['inspect', 'resolve-base', 'add-worktree', 'verify']);
  });

  it('fetches only the missing remote-shaped base ref — no tags, no other branches', async () => {
    const seed = await makeRepo(root, 'seed');
    git(seed, 'checkout', '-b', 'feature/base');
    await fs.writeFile(path.join(seed, 'base.txt'), 'base\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-m', 'base branch');
    git(seed, 'tag', 'v1');
    const originPath = path.join(root, 'origin.git');
    git(root, 'init', '--bare', originPath);
    git(seed, 'push', originPath, 'main', 'feature/base', 'v1');

    const repoPath = await makeRepo(root, 'repo');
    git(repoPath, 'remote', 'add', 'origin', originPath);
    expect(git(repoPath, 'branch', '-r')).toBe('');

    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'remote-wt'),
      branch: 'feature/from-remote',
      baseRef: 'origin/feature/base',
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({ status: 'succeeded' });
    expect(stages).toContain('fetch-base');
    const remoteRefs = git(repoPath, 'for-each-ref', 'refs/remotes', '--format=%(refname)');
    expect(remoteRefs).toBe('refs/remotes/origin/feature/base');
    expect(git(repoPath, 'tag')).toBe('');
    expect(
      git(repoPath, 'for-each-ref', 'refs/heads/feature/from-remote', '--format=%(upstream:short)')
    ).toBe('');
  });

  it("fails creation cleanly with git's error when the remote base ref does not exist", async () => {
    const originPath = path.join(root, 'origin.git');
    git(root, 'init', '--bare', originPath);
    const repoPath = await makeRepo(root, 'repo');
    git(repoPath, 'remote', 'add', 'origin', originPath);

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'doomed-wt'),
      branch: 'feature/doomed',
      baseRef: 'origin/never-pushed',
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'resolve-base' });
  });

  it('does not remove a live worktree when path validation fails', async () => {
    const repoPath = await makeRepo(root, 'validation-repo');
    const worktreePath = path.join(root, 'live-wt');
    git(repoPath, 'worktree', 'add', '-b', 'feature/live', worktreePath, 'main');
    await fs.writeFile(path.join(worktreePath, 'uncommitted.txt'), 'keep me\n');
    validatePathOverride.current = async () => {
      throw Object.assign(new Error('injected EIO'), { code: 'EIO' });
    };

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      branch: 'feature/live',
      baseRef: 'main',
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'inspect' });
    expect(await fs.readFile(path.join(worktreePath, 'uncommitted.txt'), 'utf8')).toBe('keep me\n');
  });

  it('does not remove a worktree created while base fetch fails', async () => {
    const repoPath = await makeRepo(root, 'fetch-race-repo');
    const worktreePath = path.join(root, 'fetch-race-wt');
    git(repoPath, 'remote', 'add', 'origin', path.join(root, 'missing.git'));
    const context = contextWithGitHook(repoPath, async (args) => {
      if (args[0] !== 'fetch') return;
      git(repoPath, 'worktree', 'add', '-b', 'feature/fetch-race', worktreePath, 'main');
      await Promise.reject(new Error('injected fetch failure'));
    });

    const result = await executeCreateWorktree({
      git: context,
      repositoryPath: repoPath,
      worktreePath,
      branch: 'feature/fetch-race',
      baseRef: 'origin/missing',
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'resolve-base' });
    expect(await fs.readFile(path.join(worktreePath, 'README.md'), 'utf8')).toBe(
      '# fetch-race-repo\n'
    );
  });

  it('does not remove a worktree that wins just before our add fails', async () => {
    const repoPath = await makeRepo(root, 'add-race-repo');
    const worktreePath = path.join(root, 'add-race-wt');
    const context = contextWithGitHook(repoPath, async (args) => {
      if (args[0] !== 'worktree' || args[1] !== 'add') return;
      git(repoPath, 'worktree', 'add', '-b', 'feature/add-race', worktreePath, 'main');
      await Promise.reject(new Error('injected add failure'));
    });

    const result = await executeCreateWorktree({
      git: context,
      repositoryPath: repoPath,
      worktreePath,
      branch: 'feature/add-race',
      baseRef: 'main',
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'add-worktree' });
    expect(await fs.readFile(path.join(worktreePath, 'README.md'), 'utf8')).toBe(
      '# add-race-repo\n'
    );
  });

  it('failed post-checkout hook leaves no branch or worktree', async () => {
    const repoPath = await makeRepo(root, 'hook-repo');
    const hook = path.join(repoPath, '.git', 'hooks', 'post-checkout');
    await fs.writeFile(hook, '#!/bin/sh\nexit 1\n');
    await chmod(hook, 0o755);
    const worktreePath = path.join(root, 'hook-wt');

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      branch: 'feature/hook-failure',
      baseRef: 'main',
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'add-worktree' });
    expect(git(repoPath, 'branch', '--list', 'feature/hook-failure')).toBe('');
    await expect(fs.lstat(worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

// A worktree directory deleted out-of-band leaves its git registration behind; the
// inspect stage clears exactly the stale registrations that would block this creation.
describe('executeCreateWorktree stale registrations', () => {
  let root: string;
  let repoPath: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-create-stale-')));
    repoPath = await makeRepo(root, 'repo');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function addDeletedWorktree(worktreePath: string, ...addArgs: string[]): Promise<void> {
    git(repoPath, 'worktree', 'add', ...addArgs, worktreePath, 'main');
    await fs.rm(worktreePath, { recursive: true, force: true });
  }

  function create(worktreePath: string, branch: string, context = gitContext) {
    return executeCreateWorktree({
      git: context,
      repositoryPath: repoPath,
      worktreePath,
      branch,
      baseRef: 'main',
      onStage: () => undefined,
    });
  }

  function registrations(): string {
    return git(repoPath, 'worktree', 'list', '--porcelain');
  }

  it('recreates a worktree at the path of a deleted one', async () => {
    const worktreePath = path.join(root, 'wt');
    await addDeletedWorktree(worktreePath, '-b', 'feature/x');

    const result = await create(worktreePath, 'feature/x');

    expect(result).toMatchObject({ status: 'succeeded', createdWorktree: true });
    expect(git(worktreePath, 'branch', '--show-current')).toBe('feature/x');
    expect(registrations()).not.toContain('prunable');
  });

  it('frees a branch still held by a deleted worktree at another path', async () => {
    const stalePath = path.join(root, 'old-wt');
    await addDeletedWorktree(stalePath, '-b', 'feature/y');
    const worktreePath = path.join(root, 'new-wt');

    const result = await create(worktreePath, 'feature/y');

    expect(result).toMatchObject({ status: 'succeeded', createdWorktree: true });
    expect(git(worktreePath, 'branch', '--show-current')).toBe('feature/y');
    expect(registrations()).not.toContain(`worktree ${stalePath}\n`);
  });

  it('matches a stale registration reached through a symlinked worktree root', async () => {
    // Git records real paths; the missing target must still resolve the symlink.
    const linkedRoot = path.join(root, 'linked');
    await fs.symlink(root, linkedRoot, 'dir');
    const worktreePath = path.join(linkedRoot, 'wt');
    await addDeletedWorktree(worktreePath, '--detach');

    const result = await create(worktreePath, 'feature/fresh');

    expect(result).toMatchObject({ status: 'succeeded', createdWorktree: true });
    expect(git(worktreePath, 'branch', '--show-current')).toBe('feature/fresh');
  });

  it('leaves stale registrations that do not block the creation alone', async () => {
    const unrelatedPath = path.join(root, 'unrelated-wt');
    await addDeletedWorktree(unrelatedPath, '-b', 'other');

    const result = await create(path.join(root, 'new-wt'), 'feature/z');

    expect(result).toMatchObject({ status: 'succeeded' });
    expect(registrations()).toContain(`worktree ${unrelatedPath}\n`);
  });

  it('keeps a locked registration and its claim on the branch', async () => {
    const lockedPath = path.join(root, 'locked-wt');
    git(repoPath, 'worktree', 'add', '-b', 'feature/locked', lockedPath, 'main');
    git(repoPath, 'worktree', 'lock', '--reason', 'offline drive', lockedPath);
    await fs.rm(lockedPath, { recursive: true, force: true });

    const result = await create(path.join(root, 'new-wt'), 'feature/locked');

    // Git's own refusal reaches the durable outcome, not just an exit code.
    expect(result).toMatchObject({
      status: 'failed',
      stage: 'add-worktree',
      message: expect.stringMatching(/fatal: 'feature\/locked' is already/),
    });
    expect(registrations()).toContain('locked offline drive');
  });

  /** A context whose first cleanup (a `worktree` mutation besides add) waits on `race`. */
  function racingCleanup(race: () => unknown): RegistryGitContext {
    let raced = false;
    return {
      ...gitContext,
      exec: (cwd, options) => {
        const inner = gitContext.exec(cwd, options);
        return {
          ...inner,
          exec: async (args, execOptions) => {
            if (!raced && args[0] === 'worktree' && !['list', 'add'].includes(args[1] ?? '')) {
              raced = true;
              await race();
            }
            return inner.exec(args, execOptions);
          },
        };
      },
    };
  }

  it('tolerates a stale registration cleared concurrently', async () => {
    const worktreePath = path.join(root, 'wt');
    await addDeletedWorktree(worktreePath, '-b', 'feature/race');

    const result = await create(
      worktreePath,
      'feature/race',
      racingCleanup(() => git(repoPath, 'worktree', 'prune'))
    );

    expect(result).toMatchObject({ status: 'succeeded', createdWorktree: true });
  });

  it('never deletes a checkout a concurrent creation recreated at the stale path', async () => {
    const stalePath = path.join(root, 'wt');
    await addDeletedWorktree(stalePath, '-b', 'feature/contested');
    // Both creations see the stale registration; the one recreating its path lands
    // before the other's cleanup runs, and wins the branch.
    let first: Awaited<ReturnType<typeof create>> | undefined;
    const racing = racingCleanup(async () => {
      first = await create(stalePath, 'feature/contested');
    });

    const second = await create(path.join(root, 'other-wt'), 'feature/contested', racing);

    expect(first).toMatchObject({ status: 'succeeded', createdWorktree: true });
    await expect(fs.access(stalePath)).resolves.toBeUndefined();
    expect(git(stalePath, 'branch', '--show-current')).toBe('feature/contested');
    expect(second).toMatchObject({ status: 'failed', stage: 'add-worktree' });
  });
});

// Integration tests for the gitSetup stages (spec: pr-workspace-model provisioning):
// fetch-branch materializes refs/heads/<branch> from an arbitrary source ref with a
// plain (never force) refspec, configure-branch writes upstream tracking and the PR
// breadcrumb idempotently, and failures stage-tag and roll back like every other stage.
describe('executeCreateWorktree gitSetup', () => {
  let root: string;
  let repoPath: string;
  let originPath: string;
  let prHeadOid: string;

  const gitSetup = {
    fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/7/head' },
    upstream: { remote: 'origin', mergeRef: 'refs/pull/7/head' },
    breadcrumb: { prUrl: 'https://github.com/acme/repo/pull/7' },
  };

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-gitsetup-')));
    ({ originPath, prHeadOid } = await makePrRemote(root, 'origin'));
    repoPath = await makeRepo(root, 'repo');
    git(repoPath, 'remote', 'add', 'origin', originPath);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('fetches the source ref into the branch, checks it out, and configures it', async () => {
    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'pr-wt'),
      branch: 'pr/7/fix',
      baseRef: null,
      gitSetup,
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({
      status: 'succeeded',
      createdWorktree: true,
      createdBranch: true,
    });
    expect(stages).toEqual([
      'inspect',
      'fetch-branch',
      'add-worktree',
      'configure-branch',
      'verify',
    ]);
    expect(git(repoPath, 'rev-parse', 'refs/heads/pr/7/fix')).toBe(prHeadOid);
    expect(git(path.join(root, 'pr-wt'), 'branch', '--show-current')).toBe('pr/7/fix');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.remote')).toBe('origin');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.merge')).toBe('refs/pull/7/head');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.emdash-pr-url')).toBe(
      'https://github.com/acme/repo/pull/7'
    );
  });

  it('reuses an existing branch untouched (fetch skipped) and still configures it', async () => {
    git(repoPath, 'branch', 'pr/7/fix');
    const localOid = git(repoPath, 'rev-parse', 'refs/heads/pr/7/fix');
    expect(localOid).not.toBe(prHeadOid);

    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'reuse-wt'),
      branch: 'pr/7/fix',
      baseRef: null,
      gitSetup,
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({
      status: 'succeeded',
      createdWorktree: true,
      createdBranch: false,
    });
    expect(stages).not.toContain('fetch-branch');
    expect(stages).toContain('configure-branch');
    // The replay rule: refs/heads/<branch> is never force-updated by the host.
    expect(git(repoPath, 'rev-parse', 'refs/heads/pr/7/fix')).toBe(localOid);
    expect(git(repoPath, 'config', 'branch.pr/7/fix.remote')).toBe('origin');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.emdash-pr-url')).toBe(
      'https://github.com/acme/repo/pull/7'
    );
  });

  it('a fetchBranch without upstream or breadcrumb never runs configure-branch', async () => {
    const stages: string[] = [];
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'plain-wt'),
      branch: 'pr/7/plain',
      baseRef: null,
      gitSetup: { fetchBranch: gitSetup.fetchBranch, followRef: true },
      onStage: (stage) => stages.push(stage),
    });

    expect(result).toMatchObject({ status: 'succeeded' });
    expect(stages).toContain('fetch-branch');
    expect(stages).not.toContain('configure-branch');
  });

  it('a failed fetch is a stage-tagged fetch-branch failure leaving no debris branch', async () => {
    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'doomed-wt'),
      branch: 'pr/999/missing',
      baseRef: null,
      gitSetup: {
        fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/999/head' },
        breadcrumb: { prUrl: 'https://github.com/acme/repo/pull/999' },
      },
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'fetch-branch' });
    expect(git(repoPath, 'branch', '--list', 'pr/999/missing')).toBe('');
    await expect(fs.access(path.join(root, 'doomed-wt'))).rejects.toThrow();
  });

  it('a failed configure-branch rolls back the worktree and the fetched branch', async () => {
    // A stale config lock makes every `git config` write fail while fetch and
    // worktree-add (which never touch the config file) still succeed.
    await fs.writeFile(path.join(repoPath, '.git', 'config.lock'), '');

    const result = await executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath: path.join(root, 'locked-wt'),
      branch: 'pr/7/locked',
      baseRef: null,
      gitSetup: {
        fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/7/head' },
        upstream: { remote: 'origin', mergeRef: 'refs/pull/7/head' },
      },
      onStage: () => undefined,
    });

    expect(result).toMatchObject({ status: 'failed', stage: 'configure-branch' });
    expect(git(repoPath, 'branch', '--list', 'pr/7/locked')).toBe('');
    expect(gitConfigOrEmpty(repoPath, '--get-regexp', '^branch\\.pr/7/locked\\.')).toBe('');
    await expect(fs.access(path.join(root, 'locked-wt'))).rejects.toThrow();
  });
});
