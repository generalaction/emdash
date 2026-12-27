import { promises as fs } from 'node:fs';
import { chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExecError } from '#services/exec/api';
import { executeCreateWorktree } from './create-worktree';
import { createRegistryGitContext, type RegistryGitContext } from './git-context';
import { exists, git, makeRepo } from './registry-test-support';

// Unit tests for the foreground pipeline's resolve-base stage (spec:
// workspace-activation-speed): creation never fetches when the base ref resolves
// locally; an unresolvable remote-shaped ref triggers exactly one targeted fetch.

const gitContext = createRegistryGitContext();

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

/** Windows allows no newline in a path; Git lists such a worktree correctly since 2.36 (`-z`). */
function listsNewlinePaths(): boolean {
  const [major = 0, minor = 0] = git(os.tmpdir(), '--version').match(/\d+/g)!.map(Number);
  return process.platform !== 'win32' && (major > 2 || (major === 2 && minor >= 36));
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

  it('does not remove a second creator when our add fails', async () => {
    const repoPath = await makeRepo(root, 'add-race-repo');
    const worktreePath = path.join(root, 'add-race-wt');
    const context = contextWithGitHook(repoPath, async (args) => {
      if (args[0] !== 'worktree' || args[1] !== 'add') return;
      git(repoPath, 'worktree', 'add', '-b', 'feature/add-race', worktreePath, 'main');
      await fs.writeFile(path.join(worktreePath, 'uncommitted.txt'), 'keep me\n');
      throw new Error('injected add failure');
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
    expect(await fs.readFile(path.join(worktreePath, 'uncommitted.txt'), 'utf8')).toBe('keep me\n');
    expect(git(repoPath, 'branch', '--list', 'feature/add-race')).toContain('feature/add-race');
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
    await fs.symlink(root, linkedRoot, 'junction');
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
    await expect(fs.access(path.join(root, 'locked-wt'))).rejects.toThrow();
  });
});

// Rollback deletes only what the failed attempt provably created: a worktree carrying the
// attempt's lock, and a branch still at the commit the attempt created it at.
describe('executeCreateWorktree rollback ownership', () => {
  let root: string;
  let repoPath: string;
  let worktreePath: string;
  let mainOid: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-create-owner-')));
    repoPath = await makeRepo(root, 'repo');
    worktreePath = path.join(root, 'wt');
    mainOid = git(repoPath, 'rev-parse', 'main');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function installPostCheckout(...lines: string[]): Promise<void> {
    const hook = path.join(repoPath, '.git', 'hooks', 'post-checkout');
    await fs.mkdir(path.dirname(hook), { recursive: true });
    await fs.writeFile(hook, ['#!/bin/sh', ...lines, ''].join('\n'));
    await chmod(hook, 0o755);
  }

  function create(
    branch: string,
    overrides: Partial<Parameters<typeof executeCreateWorktree>[0]> = {}
  ) {
    return executeCreateWorktree({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      branch,
      baseRef: 'main',
      onStage: () => undefined,
      ...overrides,
    });
  }

  function branchOid(branch: string): string {
    return git(repoPath, 'for-each-ref', `refs/heads/${branch}`, '--format=%(objectname)');
  }

  function registrations(): string {
    return git(repoPath, 'worktree', 'list', '--porcelain');
  }

  describe('a failing post-checkout hook', () => {
    it('leaves neither the new worktree nor the new branch, and a retry succeeds', async () => {
      await installPostCheckout('echo made > hook-created.txt', 'echo hook says no >&2', 'exit 3');

      const result = await create('feature/hook');

      expect(result).toMatchObject({
        status: 'failed',
        stage: 'add-worktree',
        message: expect.stringContaining('hook says no'),
      });
      expect(await exists(worktreePath)).toBe(false);
      expect(registrations()).not.toContain(worktreePath);
      expect(branchOid('feature/hook')).toBe('');

      await fs.rm(path.join(repoPath, '.git', 'hooks', 'post-checkout'));
      expect(await create('feature/hook')).toMatchObject({
        status: 'succeeded',
        createdWorktree: true,
        createdBranch: true,
      });
    });

    it('removes the worktree of an existing branch and keeps the branch', async () => {
      git(repoPath, 'branch', 'existing');
      await installPostCheckout('exit 1');

      const result = await create('existing');

      expect(result).toMatchObject({ status: 'failed', stage: 'add-worktree' });
      expect(await exists(worktreePath)).toBe(false);
      expect(registrations()).not.toContain(worktreePath);
      expect(branchOid('existing')).toBe(mainOid);
    });

    it('keeps a branch the hook committed to', async () => {
      await installPostCheckout('git commit --quiet --allow-empty -m hook', 'exit 1');
      git(repoPath, 'config', 'user.name', 'Test');
      git(repoPath, 'config', 'user.email', 'test@example.com');

      const result = await create('feature/hook-commit');

      expect(result).toMatchObject({ status: 'failed', stage: 'add-worktree' });
      expect(await exists(worktreePath)).toBe(false);
      expect(branchOid('feature/hook-commit')).not.toBe('');
      expect(branchOid('feature/hook-commit')).not.toBe(mainOid);
    });

    it('keeps a worktree that another creation reused while the hook ran', async () => {
      const running = path.join(root, 'hook-running');
      const proceed = path.join(root, 'hook-proceed');
      await installPostCheckout(
        `touch '${running}'`,
        `while [ ! -e '${proceed}' ]; do sleep 0.05; done`,
        'exit 1'
      );

      const first = create('feature/shared');
      while (!(await exists(running))) await new Promise((resolve) => setTimeout(resolve, 20));
      const second = await create('feature/shared');
      await fs.writeFile(proceed, '');

      expect(second).toMatchObject({ status: 'succeeded', createdWorktree: false });
      expect(await first).toMatchObject({ status: 'failed', stage: 'add-worktree' });
      expect(git(worktreePath, 'branch', '--show-current')).toBe('feature/shared');
      expect(registrations()).not.toContain('locked');
    });
  });

  it('never removes a worktree while another creation is taking it over', async () => {
    let second: ReturnType<typeof create> | undefined;
    const context: RegistryGitContext = {
      ...contextWithGitHook(repoPath, async (args) => {
        if (args[1] !== 'remove' || second) return;
        // Our lock check has passed; the other creation now finds the worktree.
        second = create('feature/taken');
        await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 500))]);
      }),
      locks: gitContext.locks,
    };
    await installPostCheckout('exit 1');

    const first = await create('feature/taken', { git: context });

    expect(first).toMatchObject({ status: 'failed', stage: 'add-worktree' });
    // It must not report a worktree that is gone.
    expect(await second).toMatchObject({ status: 'failed' });
    expect(await exists(worktreePath)).toBe(false);
  });

  it('keeps the branch when somebody checks it out during rollback', async () => {
    const other = path.join(root, 'other');
    const context = contextWithGitHook(repoPath, (args) => {
      if (args[1] === 'unlock') throw new Error('injected unlock failure');
      if (args[1] === 'add' && args.includes('--no-checkout')) {
        git(repoPath, 'worktree', 'add', other, 'feature/wanted');
      }
    });

    const result = await create('feature/wanted', { git: context });

    expect(result).toMatchObject({ status: 'failed', stage: 'verify' });
    expect(branchOid('feature/wanted')).toBe(mainOid);
    expect(git(other, 'status', '--porcelain')).toBe('');
  });

  it('lets nobody check the branch out while it is being deleted', async () => {
    let refusal = '';
    const context = contextWithGitHook(repoPath, (args) => {
      if (args[1] === 'unlock') throw new Error('injected unlock failure');
      if (args[0] !== 'update-ref' || args[2] !== 'refs/heads/feature/going') return;
      try {
        git(repoPath, 'worktree', 'add', path.join(root, 'other'), 'feature/going');
      } catch (error) {
        refusal = String(error);
      }
    });

    await create('feature/going', { git: context });

    expect(refusal).toMatch(/already (checked out|used by worktree) at/);
    expect(branchOid('feature/going')).toBe('');
    expect(registrations().match(/^worktree /gm)).toHaveLength(1);
  });

  it('leaves the worktree unlocked after a passing post-checkout hook', async () => {
    await installPostCheckout('echo made > hook-created.txt');

    const result = await create('feature/happy');

    expect(result).toMatchObject({ status: 'succeeded', createdBranch: true });
    expect(await exists(path.join(worktreePath, 'hook-created.txt'))).toBe(true);
    expect(registrations()).not.toContain('locked');
    git(repoPath, 'worktree', 'remove', '--force', worktreePath);
  });

  it('rolls back instead of leaving a worktree it cannot unlock', async () => {
    const context = contextWithGitHook(repoPath, (args) => {
      if (args[1] === 'unlock') throw new Error('injected unlock failure');
    });

    const result = await create('feature/stuck', { git: context });

    expect(result).toMatchObject({
      status: 'failed',
      stage: 'verify',
      message: 'injected unlock failure',
    });
    expect(await exists(worktreePath)).toBe(false);
    expect(branchOid('feature/stuck')).toBe('');
  });

  it.each(['wt', ...(listsNewlinePaths() ? ['new\nline'] : [])])(
    'clears the lock of an interrupted creation on reuse, but no other lock (%j)',
    async (name) => {
      worktreePath = path.join(root, name);
      let reason = '';
      const interrupted = contextWithGitHook(repoPath, (args) => {
        if (args[1] === 'add') reason = args[args.indexOf('--reason') + 1] ?? '';
      });
      await create('feature/reused', { git: interrupted });
      expect(reason).not.toBe('');

      git(repoPath, 'worktree', 'lock', '--reason', reason, worktreePath);
      expect(await create('feature/reused')).toMatchObject({
        status: 'succeeded',
        createdWorktree: false,
      });
      expect(registrations()).not.toContain('locked');

      git(repoPath, 'worktree', 'lock', '--reason', 'offline drive', worktreePath);
      expect(await create('feature/reused')).toMatchObject({ status: 'succeeded' });
      expect(registrations()).toContain('locked offline drive');
    }
  );

  it('adds the worktree unlocked when git does not know --reason', async () => {
    const adds: string[][] = [];
    const context = contextWithGitHook(repoPath, (args) => {
      if (args[1] !== 'add') return;
      adds.push(args);
      if (args.includes('--reason')) {
        throw new ExecError('git', args, 129, '', "error: unknown option `reason'\nusage: git");
      }
    });

    const result = await create('feature/old-git', { git: context });

    expect(result).toMatchObject({ status: 'succeeded', createdBranch: true });
    expect(adds).toHaveLength(2);
    expect(adds[1]).not.toContain('--lock');
    expect(registrations()).not.toContain('locked');
  });

  it('concurrent creations of one branch never damage the one that wins', async () => {
    const paths = ['a', 'b', 'c', 'd'].map((name) => path.join(root, name));

    const results = await Promise.all(
      paths.map((target) => create('feature/contested', { worktreePath: target }))
    );

    const winners = paths.filter((_, index) => results[index]!.status === 'succeeded');
    expect(winners).toHaveLength(1);
    expect(git(winners[0]!, 'branch', '--show-current')).toBe('feature/contested');
    expect(branchOid('feature/contested')).toBe(mainOid);
    expect(registrations().match(/^worktree /gm)).toHaveLength(2);
    expect(registrations()).not.toContain('locked');
  });

  describe('fetch-branch', () => {
    let prHeadOid: string;
    let originMainOid: string;
    const gitSetup = {
      fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/7/head' },
      breadcrumb: { prUrl: 'https://github.com/acme/repo/pull/7' },
    };

    beforeEach(async () => {
      const origin = await makePrRemote(root, 'origin');
      prHeadOid = origin.prHeadOid;
      git(repoPath, 'remote', 'add', 'origin', origin.originPath);
      git(repoPath, 'fetch', '--quiet', 'origin', 'main');
      originMainOid = git(repoPath, 'rev-parse', 'refs/remotes/origin/main');
    });

    /** Somebody else creates the branch, one fast-forward behind, just before our fetch. */
    function racingBranch(branch: string): RegistryGitContext {
      return contextWithGitHook(repoPath, (args) => {
        if (args[0] === 'fetch') git(repoPath, 'branch', branch, originMainOid);
      });
    }

    it('reuses a branch created during the fetch without moving it', async () => {
      const result = await create('pr/7/race', {
        git: racingBranch('pr/7/race'),
        baseRef: null,
        gitSetup,
      });

      expect(result).toMatchObject({ status: 'succeeded', createdBranch: false });
      expect(branchOid('pr/7/race')).toBe(originMainOid);
      expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(originMainOid);
      expect(git(repoPath, 'for-each-ref', 'refs/emdash')).toBe('');
    });

    it('keeps a branch created during the fetch when a later stage fails', async () => {
      await fs.writeFile(path.join(repoPath, '.git', 'config.lock'), '');

      const result = await create('pr/7/race', {
        git: racingBranch('pr/7/race'),
        baseRef: null,
        gitSetup,
      });

      expect(result).toMatchObject({ status: 'failed', stage: 'configure-branch' });
      expect(branchOid('pr/7/race')).toBe(originMainOid);
      expect(await exists(worktreePath)).toBe(false);
    });

    it('keeps a branch created during a fetch that fails', async () => {
      const result = await create('pr/7/race', {
        git: racingBranch('pr/7/race'),
        baseRef: null,
        gitSetup: { fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/999/head' } },
      });

      expect(result).toMatchObject({
        status: 'failed',
        stage: 'fetch-branch',
        message: expect.stringContaining("couldn't find remote ref refs/pull/999/head"),
      });
      expect(branchOid('pr/7/race')).toBe(originMainOid);
    });

    it('keeps the fetched branch once somebody else moved it', async () => {
      const context = contextWithGitHook(repoPath, (args) => {
        if (args[0] !== 'config') return;
        git(repoPath, 'update-ref', 'refs/heads/pr/7/moved', originMainOid);
        throw new Error('injected config failure');
      });

      const result = await create('pr/7/moved', { git: context, baseRef: null, gitSetup });

      expect(result).toMatchObject({ status: 'failed', stage: 'configure-branch' });
      expect(await exists(worktreePath)).toBe(false);
      expect(branchOid('pr/7/moved')).toBe(originMainOid);
    });

    it('removes the fetched branch and its config when a later config write fails', async () => {
      const context = contextWithGitHook(repoPath, (args) => {
        if (args[1]?.endsWith('emdash-pr-url')) throw new Error('injected config failure');
      });

      const result = await create('pr/7/partial', {
        git: context,
        baseRef: null,
        gitSetup: { ...gitSetup, upstream: { remote: 'origin', mergeRef: 'refs/pull/7/head' } },
      });

      expect(result).toMatchObject({ status: 'failed', stage: 'configure-branch' });
      expect(branchOid('pr/7/partial')).toBe('');
      expect(git(repoPath, 'config', '--list')).not.toContain('branch.pr/7/partial.');
    });

    it('removes the worktree and the fetched branch when the post-checkout hook fails', async () => {
      await installPostCheckout('exit 1');

      const result = await create('pr/7/hook', { baseRef: null, gitSetup });

      expect(result).toMatchObject({ status: 'failed', stage: 'add-worktree' });
      expect(await exists(worktreePath)).toBe(false);
      expect(branchOid('pr/7/hook')).toBe('');
      expect(git(repoPath, 'for-each-ref', 'refs/emdash')).toBe('');
      expect(git(repoPath, 'cat-file', '-t', prHeadOid)).toBe('commit');
    });

    it('does not create the branch underneath a worktree that has no commit yet', async () => {
      git(repoPath, 'symbolic-ref', 'HEAD', 'refs/heads/pr/7/unborn');

      const result = await create('pr/7/unborn', { baseRef: null, gitSetup });

      expect(result).toMatchObject({ status: 'failed', stage: 'fetch-branch' });
      expect(branchOid('pr/7/unborn')).toBe('');
    });
  });
});
