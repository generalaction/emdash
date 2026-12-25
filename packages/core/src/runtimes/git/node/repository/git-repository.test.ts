import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type { RepositoryIdentity } from '#runtimes/git/node/allocation/identity';
import { bindGitDir } from '#runtimes/git/node/exec/git-exec';
import { hostPath } from '#runtimes/git/node/testing/paths';
import { createBoundExec, type BoundExec } from '#services/exec/api';
import { GitRepository } from './git-repository';
import { deleteHiddenPrRef } from './ops/hidden-pr-ref';

const execFileAsync = promisify(execFile);

/** Git before 2.36 lacks `worktree list -z`, so a newline in a path cannot round-trip. */
const gitListsNewlinePaths = (() => {
  const [major = 0, minor = 0] = execFileSync('git', ['--version'], { encoding: 'utf8' })
    .match(/(\d+)\.(\d+)/)
    ?.slice(1)
    .map(Number) ?? [0, 0];
  return major > 2 || (major === 2 && minor >= 36);
})();

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout;
}

async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'emdash-git-repository-'));
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'Test User']);
  await writeFile(path.join(repo, 'tracked.txt'), 'before\n', 'utf8');
  await git(repo, ['add', 'tracked.txt']);
  await git(repo, ['commit', '-m', 'init']);
  return await realpath(repo);
}

async function makeRepository() {
  const repo = await makeRepo();
  const gitCommonDir = await realpath(path.join(repo, '.git'));
  const objectStoreDir = await realpath(path.join(gitCommonDir, 'objects'));
  const identity = {
    repositoryId: gitCommonDir,
    objectStoreId: objectStoreDir,
    gitCommonDir,
    objectStoreDir,
  } as RepositoryIdentity;
  const repository = new GitRepository({
    identity,
    exec: bindGitDir(
      // LC_ALL=C keeps Git's diagnostics English, as in production, so a -z rejection is recognised.
      createBoundExec({ file: 'git', cwd: tmpdir(), env: { ...process.env, LC_ALL: 'C' } }),
      gitCommonDir
    ),
  });
  const cleanup = async () => {
    await rm(repo, { recursive: true, force: true });
  };
  return { repo, repository, cleanup };
}

describe('GitRepository', () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid hidden PR number %s',
    async (prNumber) => {
      const run = vi.fn();
      const exec = { exec: run } as never;
      await expect(deleteHiddenPrRef(exec, prNumber)).rejects.toThrow('Invalid hidden PR number');
      expect(run).not.toHaveBeenCalled();
    }
  );

  it('deletes a hidden PR ref directly with update-ref -d', async () => {
    const run = vi.fn().mockResolvedValueOnce({ stdout: '', stderr: '' });
    const exec = { exec: run } as never;
    await expect(deleteHiddenPrRef(exec, 42)).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledExactlyOnceWith(['update-ref', '-d', 'refs/emdash/pr/42/head']);
  });

  it('deletes a hidden PR ref from a real repository idempotently', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    try {
      const head = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['update-ref', 'refs/emdash/pr/42/head', head]);
      await expect(repository.deletePrRef(42)).resolves.toEqual({
        success: true,
        data: undefined,
      });
      await expect(
        git(repo, ['rev-parse', '--verify', 'refs/emdash/pr/42/head'])
      ).rejects.toThrow();
      await expect(repository.deletePrRef(42)).resolves.toEqual({
        success: true,
        data: undefined,
      });
    } finally {
      await cleanup();
    }
  });

  it.each([
    { name: 'GitHub default', sourceRef: undefined, remoteRef: 'refs/pull/42/head', isFork: false },
    {
      name: 'GitLab same-project',
      sourceRef: 'refs/merge-requests/42/head',
      remoteRef: 'refs/merge-requests/42/head',
      isFork: false,
    },
    {
      name: 'GitLab fork',
      sourceRef: 'refs/merge-requests/42/head',
      remoteRef: 'refs/merge-requests/42/head',
      isFork: true,
    },
  ])(
    'fetches the missing review head using $name refs',
    async ({ sourceRef, remoteRef, isFork }) => {
      const { repo, repository, cleanup } = await makeRepository();
      const remoteRepo = await makeRepo();
      try {
        await git(remoteRepo, ['checkout', '-b', 'feature/review']);
        await writeFile(path.join(remoteRepo, 'review.txt'), 'review content\n');
        await git(remoteRepo, ['add', 'review.txt']);
        await git(remoteRepo, ['commit', '-m', 'review change']);
        const head = (await git(remoteRepo, ['rev-parse', 'HEAD'])).trim();
        await git(remoteRepo, ['update-ref', remoteRef, head]);
        await git(remoteRepo, ['checkout', 'main']);
        await git(remoteRepo, ['branch', '-D', 'feature/review']);
        await git(repo, ['remote', 'add', 'target', remoteRepo]);
        const originalHead = await git(repo, ['rev-parse', 'HEAD']);
        expect(
          await repository.fetchPrForReview({
            prNumber: 42,
            sourceRef,
            headRefName: 'feature/review',
            headRepositoryUrl: '/unavailable-fork',
            localBranch: 'review/42',
            isFork,
            configuredRemote: 'target',
          })
        ).toEqual({ success: true, data: undefined });
        expect((await git(repo, ['rev-parse', 'refs/heads/review/42'])).trim()).toBe(head);
        expect(await git(repo, ['rev-parse', 'HEAD'])).toBe(originalHead);
        expect((await git(repo, ['remote'])).trim()).toBe('target');
      } finally {
        await cleanup();
        await rm(remoteRepo, { recursive: true, force: true });
      }
    }
  );

  it('force-updates only a hidden PR ref and leaves local tags and branches alone', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    const remoteRepo = await makeRepo();
    try {
      const base = (await git(remoteRepo, ['rev-parse', 'main'])).trim();
      const commitOff = async (message: string) => {
        await git(remoteRepo, ['checkout', '-q', '--detach', base]);
        await git(remoteRepo, ['commit', '-q', '--allow-empty', '-m', message]);
        const oid = (await git(remoteRepo, ['rev-parse', 'HEAD'])).trim();
        await git(remoteRepo, ['checkout', '-q', 'main']);
        return oid;
      };
      // The PR head's branch is named `main`, like the branch checked out locally.
      const firstHead = await commitOff('pr head');
      await git(remoteRepo, ['update-ref', 'refs/pull/42/head', firstHead]);
      await git(remoteRepo, ['tag', 'v1', base]);
      await git(remoteRepo, ['tag', 'pr-only', firstHead]);
      await git(repo, ['remote', 'add', 'origin', remoteRepo]);
      await git(repo, ['config', 'remote.origin.tagOpt', '--tags']);
      await git(repo, ['fetch', '-q', 'origin', 'main']);
      await git(repo, ['tag', '-d', 'pr-only']);
      const localRefs = async () =>
        git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags']);
      const before = await localRefs();
      const options = { refspec: '+refs/pull/42/head:refs/emdash/pr/42/head', noTags: true };
      await expect(repository.fetch('origin', {}, options)).resolves.toMatchObject({
        success: true,
      });
      expect((await git(repo, ['rev-parse', 'refs/emdash/pr/42/head'])).trim()).toBe(firstHead);

      // The remote moves a tag and force-pushes the PR head.
      await git(remoteRepo, ['tag', '-f', 'v1', firstHead]);
      const secondHead = await commitOff('pr head, rewritten');
      await git(remoteRepo, ['update-ref', 'refs/pull/42/head', secondHead]);

      await expect(repository.fetch('origin', {}, options)).resolves.toEqual({
        success: true,
        data: undefined,
      });
      expect((await git(repo, ['rev-parse', 'refs/emdash/pr/42/head'])).trim()).toBe(secondHead);
      expect(await localRefs()).toBe(before);
      expect((await git(repo, ['branch', '--show-current'])).trim()).toBe('main');
    } finally {
      await cleanup();
      await rm(remoteRepo, { recursive: true, force: true });
    }
  });

  it('throws the native abort reason before starting a fetch', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    controller.abort(reason);
    const run = vi.fn();
    const exec = { exec: run } as unknown as BoundExec;
    const repository = new GitRepository({
      identity: {} as RepositoryIdentity,
      exec,
    });

    await expect(repository.fetch('origin', { signal: controller.signal })).rejects.toBe(reason);
    expect(run).not.toHaveBeenCalled();
  });

  it('fetches tracking refs without writing FETCH_HEAD or spawning auto-maintenance', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    const remoteRepo = await makeRepo();
    const traceDir = await mkdtemp(path.join(tmpdir(), 'emdash-git-trace-'));
    const traceFile = path.join(traceDir, 'trace.log');
    try {
      await git(repo, ['remote', 'add', 'origin', remoteRepo]);
      await git(remoteRepo, ['commit', '--allow-empty', '-m', 'advance']);
      const remoteHead = (await git(remoteRepo, ['rev-parse', 'main'])).trim();

      await expect(repository.fetch('origin', { env: { GIT_TRACE: traceFile } })).resolves.toEqual({
        success: true,
        data: undefined,
      });

      expect((await git(repo, ['rev-parse', 'refs/remotes/origin/main'])).trim()).toBe(remoteHead);
      await expect(stat(path.join(repo, '.git', 'FETCH_HEAD'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const trace = await readFile(traceFile, 'utf8');
      expect(trace).toContain('built-in: git fetch');
      expect(trace).not.toMatch(/run_command: git (maintenance|gc)\b/);
    } finally {
      await cleanup();
      await rm(remoteRepo, { recursive: true, force: true });
      await rm(traceDir, { recursive: true, force: true });
    }
  });

  it('reports a missing MR ref without creating a review branch', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    const remoteRepo = await makeRepo();
    try {
      await git(repo, ['remote', 'add', 'target', remoteRepo]);
      const result = await repository.fetchPrForReview({
        prNumber: 42,
        sourceRef: 'refs/merge-requests/42/head',
        headRefName: 'feature/review',
        headRepositoryUrl: remoteRepo,
        localBranch: 'review/42',
        isFork: false,
        configuredRemote: 'target',
      });
      expect(result.success).toBe(false);
      expect(await git(repo, ['branch', '--list', 'review/42'])).toBe('');
    } finally {
      await cleanup();
      await rm(remoteRepo, { recursive: true, force: true });
    }
  });

  it('keeps canonical branch and tag names when they collide', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    try {
      await git(repo, ['tag', 'main']);

      await expect(repository.getRefs()).resolves.toMatchObject({
        branches: [
          expect.objectContaining({
            type: 'local',
            ref: 'refs/heads/main',
          }),
        ],
        tags: [expect.objectContaining({ ref: 'refs/tags/main' })],
      });
    } finally {
      await cleanup();
    }
  });

  it('computes refs and remotes from git', async () => {
    const { repository, cleanup } = await makeRepository();
    try {
      await expect(repository.getRefs()).resolves.toMatchObject({
        branches: [expect.objectContaining({ type: 'local', ref: 'refs/heads/main' })],
        tags: [],
      });
      await expect(repository.getRemotes()).resolves.toEqual({ remotes: [] });
    } finally {
      await cleanup();
    }
  });

  it('adds remotes and exposes fresh remotes on demand', async () => {
    const { repository, cleanup } = await makeRepository();
    try {
      await expect(
        repository.addRemote('origin', 'https://example.com/repo.git')
      ).resolves.toMatchObject({ success: true });
      expect((await repository.getRemotes()).remotes).toEqual([
        { name: 'origin', url: 'https://example.com/repo.git' },
      ]);
    } finally {
      await cleanup();
    }
  });

  it('removes only the named remote', async () => {
    const { repository, cleanup } = await makeRepository();
    try {
      await repository.addRemote('origin', 'https://example.com/repo.git');
      await repository.addRemote('upstream', 'https://example.com/upstream.git');

      await expect(repository.removeRemote('origin')).resolves.toMatchObject({ success: true });
      expect((await repository.getRemotes()).remotes).toEqual([
        { name: 'upstream', url: 'https://example.com/upstream.git' },
      ]);
      await expect(
        repository.addRemote('origin', 'https://example.com/other.git')
      ).resolves.toMatchObject({ success: true });
    } finally {
      await cleanup();
    }
  });

  it('reports a missing remote as a command failure', async () => {
    const { repository, cleanup } = await makeRepository();
    try {
      await expect(repository.removeRemote('origin')).resolves.toMatchObject({
        success: false,
        error: { type: 'git_error', message: expect.stringContaining('origin') },
      });
    } finally {
      await cleanup();
    }
  });

  it('rejects an option-like remote name before removing anything', async () => {
    const { repository, cleanup } = await makeRepository();
    try {
      await repository.addRemote('origin', 'https://example.com/repo.git');
      await expect(repository.removeRemote('-origin')).rejects.toThrow(
        "Invalid git revision: unsafe revision '-origin'"
      );
      expect((await repository.getRemotes()).remotes).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });

  it.each([
    ['-origin', 'https://example.com/repo.git'],
    ['origin', '-https://example.com/repo.git'],
  ])('rejects option-like remote arguments', async (name, url) => {
    const { repository, cleanup } = await makeRepository();
    try {
      const expected = name.startsWith('-')
        ? `Invalid git revision: unsafe revision '${name}'`
        : `Invalid git remote URL: unsafe URL '${url}'`;
      await expect(repository.addRemote(name, url)).rejects.toThrow(expected);
    } finally {
      await cleanup();
    }
  });

  it('rejects an option-like review repository URL before invoking Git', async () => {
    const { repository, cleanup } = await makeRepository();
    try {
      await expect(
        repository.fetchPrForReview({
          prNumber: 42,
          sourceRef: undefined,
          headRefName: 'feature/review',
          headRepositoryUrl: '-unsafe',
          localBranch: 'review/42',
          isFork: true,
          configuredRemote: 'origin',
        })
      ).rejects.toThrow("Invalid git remote URL: unsafe URL '-unsafe'");
    } finally {
      await cleanup();
    }
  });

  it('lists worktrees without embedding checkout OIDs', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    try {
      const worktrees = await repository.listWorktrees();
      expect(worktrees).toEqual([
        expect.objectContaining({
          worktreePath: hostPath(repo),
          isMain: true,
          head: expect.objectContaining({ kind: 'branch', ref: 'refs/heads/main' }),
        }),
      ]);
      expect(worktrees[0]?.head).not.toHaveProperty('oid');
    } finally {
      await cleanup();
    }
  });

  it('lists linked worktrees whose paths contain spaces and non-ASCII characters', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    const worktreesRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-worktrees-')));
    const spaced = path.join(worktreesRoot, 'feature with spaces café');
    const unicode = path.join(worktreesRoot, '作業 ツリー');
    try {
      await git(repo, ['worktree', 'add', '-q', '-b', 'feature/spaced', spaced, 'main']);
      await git(repo, ['worktree', 'add', '-q', '-b', 'feature/unicode', unicode, 'main']);
      await git(repo, ['worktree', 'lock', '--reason', 'offline drive', spaced]);

      const worktrees = await repository.listWorktrees();
      const find = (target: string) =>
        worktrees.find(
          (entry) => JSON.stringify(entry.worktreePath) === JSON.stringify(hostPath(target))
        );

      expect(worktrees).toHaveLength(3);
      expect(find(repo)).toMatchObject({ isMain: true });
      expect(find(repo)?.locked).toBeUndefined();
      expect(find(await realpath(spaced))).toMatchObject({
        isMain: false,
        head: { kind: 'branch', ref: 'refs/heads/feature/spaced' },
        locked: true,
      });
      expect(find(await realpath(unicode))).toMatchObject({
        isMain: false,
        head: { kind: 'branch', ref: 'refs/heads/feature/unicode' },
      });
      expect(find(await realpath(unicode))?.locked).toBeUndefined();
    } finally {
      await cleanup();
      await rm(worktreesRoot, { recursive: true, force: true });
    }
  });

  // A Windows filesystem cannot represent a newline in a path; the shared parser's
  // unit tests cover that case from synthetic `-z` output.
  it.skipIf(process.platform === 'win32' || !gitListsNewlinePaths)(
    'lists a linked worktree whose path contains a newline',
    async () => {
      const { repo, repository, cleanup } = await makeRepository();
      const worktreesRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-newline-')));
      const withNewline = path.join(worktreesRoot, 'line\nbreak');
      try {
        await git(repo, ['worktree', 'add', '-q', '-b', 'feature/newline', withNewline, 'main']);

        const worktrees = await repository.listWorktrees();

        const entry = worktrees.find(
          (candidate) =>
            JSON.stringify(candidate.worktreePath) === JSON.stringify(hostPath(withNewline))
        );
        expect(entry).toMatchObject({
          isMain: false,
          head: { kind: 'branch', ref: 'refs/heads/feature/newline' },
        });
      } finally {
        await cleanup();
        await rm(worktreesRoot, { recursive: true, force: true });
      }
    }
  );

  it('exposes remote HEADs from local symbolic refs in the refs state', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    try {
      const oid = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['remote', 'add', 'origin', 'https://example.com/repo.git']);
      await git(repo, ['update-ref', 'refs/remotes/origin/main', oid]);
      await git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);

      const refs = await repository.getRefs();
      expect(refs.remoteHeads).toEqual([{ remote: 'origin', ref: 'refs/remotes/origin/main' }]);
      // The HEAD symbolic ref itself never surfaces as a branch.
      expect(
        refs.branches.filter((branch) => branch.type === 'remote').map((branch) => branch.ref)
      ).toEqual(['refs/remotes/origin/main']);
    } finally {
      await cleanup();
    }
  });

  it('matches the longest configured remote name when remotes contain slashes', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    try {
      const oid = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['remote', 'add', 'team/origin', 'https://example.com/repo.git']);
      await git(repo, ['update-ref', 'refs/remotes/team/origin/feature/x', oid]);

      await expect(repository.getRefs()).resolves.toMatchObject({
        branches: [
          expect.objectContaining({ type: 'local', ref: 'refs/heads/main' }),
          expect.objectContaining({
            type: 'remote',
            ref: 'refs/remotes/team/origin/feature/x',
            remote: expect.objectContaining({ name: 'team/origin' }),
          }),
        ],
      });
    } finally {
      await cleanup();
    }
  });

  it('resolves the default branch from the remote HEAD symbolic ref', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    try {
      const oid = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      await git(repo, ['remote', 'add', 'origin', 'https://example.com/repo.git']);
      await git(repo, ['update-ref', 'refs/remotes/origin/main', oid]);
      await git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);

      await expect(repository.getDefaultBranch('origin')).resolves.toBe('main');
    } finally {
      await cleanup();
    }
  });

  it.each(['origin', 'team/upstream'])(
    'resolves the renamed default branch when %s/HEAD is dangling after pruning',
    async (remoteName) => {
      const { repo, repository, cleanup } = await makeRepository();
      const remoteRepo = await makeRepo();
      try {
        await git(repo, ['remote', 'add', remoteName, remoteRepo]);
        await git(repo, ['fetch', remoteName]);
        await git(repo, ['remote', 'set-head', remoteName, '--auto']);
        // Newer Git can recreate a dangling remote HEAD during fetch
        // (`followRemoteHEAD` defaults to `create`); keep the stale pointer.
        await git(repo, ['config', `remote.${remoteName}.followRemoteHEAD`, 'never']);
        await git(remoteRepo, ['branch', '-m', 'main', 'prod']);
        await git(repo, ['fetch', '--prune', remoteName]);

        const headRef = `refs/remotes/${remoteName}/HEAD`;
        const staleTarget = `refs/remotes/${remoteName}/main`;
        expect((await git(repo, ['symbolic-ref', headRef])).trim()).toBe(staleTarget);
        await expect(git(repo, ['rev-parse', '--verify', headRef])).rejects.toThrow();

        await expect(repository.getDefaultBranch(remoteName)).resolves.toBe('prod');
        // Discovery must not repair or otherwise mutate the user's symbolic ref.
        expect((await git(repo, ['symbolic-ref', headRef])).trim()).toBe(staleTarget);
      } finally {
        await cleanup();
        await rm(remoteRepo, { recursive: true, force: true });
      }
    }
  );

  it('answers null for a dangling remote HEAD when the remote is unavailable', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    try {
      await git(repo, ['remote', 'add', 'origin', path.join(repo, 'missing-remote.git')]);
      await git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);

      await expect(repository.getDefaultBranch('origin')).resolves.toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('looks up the remote default branch when the local symbolic ref is missing', async () => {
    const { repo, repository, cleanup } = await makeRepository();
    const remoteRepo = await makeRepo();
    try {
      await git(remoteRepo, ['branch', '-m', 'main', 'prod']);
      await git(repo, ['remote', 'add', 'origin', remoteRepo]);

      await expect(repository.getDefaultBranch('origin')).resolves.toBe('prod');
    } finally {
      await cleanup();
      await rm(remoteRepo, { recursive: true, force: true });
    }
  });

  it('answers null instead of fabricating a default branch when the remote HEAD is unknown', async () => {
    const { repository, cleanup } = await makeRepository();
    try {
      // Local `main` exists, but no remote HEAD is known — the resolver owns
      // well-known-candidate inference, so this primitive must stay honest.
      await expect(repository.getDefaultBranch('origin')).resolves.toBeNull();
    } finally {
      await cleanup();
    }
  });
});
