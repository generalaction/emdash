import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExecError } from '#services/exec/api';
import { createRegistryGitContext } from '../git-context';
import {
  createRemoteUrlCache,
  createUntrackedLinesCache,
  listRepositoryWorktrees,
  observeWorkspaceGit,
  observeWorkspaceGitRefs,
} from './observe-git';

const run = promisify(execFile);
const gitContext = createRegistryGitContext();

// Integration tests against a real temp repo: the untracked line-count cache
// must hit on unchanged files (stat-keyed), re-read changed files, respect the
// per-scan byte budget, and evict entries for files that stop being untracked.

let repo: string;

async function git(...args: string[]): Promise<void> {
  await run('git', args, { cwd: repo });
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'emdash-observe-git-'));
  await git('init');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test');
  await git('config', 'commit.gpgsign', 'false');
  await writeFile(join(repo, 'tracked.txt'), 'tracked\n');
  await git('add', '.');
  await git('commit', '-m', 'init');
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('observeWorkspaceGit and the index', () => {
  it('does not rewrite .git/index when a tracked file was only touched', async () => {
    const index = join(repo, '.git', 'index');
    await writeFile(join(repo, 'tracked.txt'), 'tracked\nmore\n');
    await git('status');
    const future = new Date(Date.now() + 60_000);
    await utimes(join(repo, 'tracked.txt'), future, future);
    // Backdate the index to a whole second an hour ago: any rewrite gives it a new mtime,
    // whatever the filesystem's timestamp granularity.
    const backdated = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
    await utimes(index, backdated, backdated);

    const observed = await observeWorkspaceGit(gitContext, repo, undefined, {
      untrackedCache: createUntrackedLinesCache(),
    });

    expect(observed?.diffStats).toEqual({ added: 1, deleted: 0 });
    expect((await stat(index)).mtimeMs).toBe(backdated.getTime());
    // Plain `git status` would have refreshed and rewritten it.
    await git('status');
    expect((await stat(index)).mtimeMs).not.toBe(backdated.getTime());
  });

  it('counts a rename as a rename, as porcelain git diff does', async () => {
    await writeFile(join(repo, 'long.txt'), 'line\n'.repeat(50));
    await git('add', 'long.txt');
    await git('commit', '-m', 'long');
    await git('mv', 'long.txt', 'moved.txt');

    const observed = await observeWorkspaceGit(gitContext, repo, undefined, {
      untrackedCache: createUntrackedLinesCache(),
    });

    expect(observed?.diffStats).toEqual({ added: 0, deleted: 0 });
  });

  it('diff-index failure reports stats unavailable', async () => {
    const context = createRegistryGitContext();
    const originalExec = context.exec;
    context.exec = (cwd, options) => {
      const inner = originalExec(cwd, options);
      return {
        ...inner,
        exec: async (args: string[], execOptions) => {
          if (args[0] === 'diff-index') throw new Error('maxBuffer exceeded');
          return inner.exec(args, execOptions);
        },
      };
    };

    const observed = await observeWorkspaceGit(context, repo, undefined, {
      untrackedCache: createUntrackedLinesCache(),
    });

    expect(observed?.diffStats).toBeNull();
  });

  it('diff-index and HEAD timeouts report stats unavailable', async () => {
    const context = createRegistryGitContext();
    const originalExec = context.exec;
    context.exec = (cwd, options) => {
      const inner = originalExec(cwd, options);
      return {
        ...inner,
        exec: async (args: string[], execOptions) => {
          if (args[0] === 'diff-index' || args[0] === 'rev-parse') {
            throw new ExecError('git', args, null, '', 'Timed out after 30000ms');
          }
          return inner.exec(args, execOptions);
        },
      };
    };

    const observed = await observeWorkspaceGit(context, repo, undefined, {
      untrackedCache: createUntrackedLinesCache(),
    });

    expect(observed?.diffStats).toBeNull();
  });
});

describe('observeWorkspaceGit untracked line counting', () => {
  it('counts untracked lines and fills the stat-keyed cache', async () => {
    await writeFile(join(repo, 'one.txt'), 'a\nb\nc\n');
    await writeFile(join(repo, 'two.txt'), 'x\n');
    const cache = createUntrackedLinesCache();

    const observed = await observeWorkspaceGit(gitContext, repo, undefined, {
      untrackedCache: cache,
    });

    expect(observed?.diffStats).toEqual({ added: 4, deleted: 0 });
    expect(cache.size).toBe(2);
    expect(cache.get('one.txt')?.lines).toBe(3);
  });

  it.skipIf(process.platform === 'win32')('untracked symlink counts as one line', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'emdash-observe-outside-'));
    try {
      await writeFile(join(outside, 'large.txt'), 'line\n'.repeat(100));
      await symlink(join(outside, 'large.txt'), join(repo, 'link.txt'));

      const observed = await observeWorkspaceGit(gitContext, repo, undefined, {
        untrackedCache: createUntrackedLinesCache(),
      });

      expect(observed?.diffStats).toEqual({ added: 1, deleted: 0 });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('serves unchanged files from the cache without re-reading them', async () => {
    await writeFile(join(repo, 'one.txt'), 'a\nb\nc\n');
    const cache = createUntrackedLinesCache();
    await observeWorkspaceGit(gitContext, repo, undefined, { untrackedCache: cache });

    // Poison the cached count: if the rescan re-read the file this sentinel
    // would be overwritten and the total would revert to 3.
    const entry = cache.get('one.txt');
    expect(entry).toBeDefined();
    cache.set('one.txt', { ...entry!, lines: 999 });

    const observed = await observeWorkspaceGit(gitContext, repo, undefined, {
      untrackedCache: cache,
    });
    expect(observed?.diffStats).toEqual({ added: 999, deleted: 0 });
  });

  it('re-reads files whose stat changed', async () => {
    await writeFile(join(repo, 'one.txt'), 'a\nb\nc\n');
    const cache = createUntrackedLinesCache();
    await observeWorkspaceGit(gitContext, repo, undefined, { untrackedCache: cache });

    const entry = cache.get('one.txt');
    cache.set('one.txt', { ...entry!, lines: 999 });
    await writeFile(join(repo, 'one.txt'), 'a\nb\nc\nd\ne\n');

    const observed = await observeWorkspaceGit(gitContext, repo, undefined, {
      untrackedCache: cache,
    });
    expect(observed?.diffStats).toEqual({ added: 5, deleted: 0 });
    expect(cache.get('one.txt')?.lines).toBe(5);
  });

  it('degrades the untracked component to null when the byte budget is exceeded', async () => {
    await writeFile(join(repo, 'big.txt'), 'line\n'.repeat(1_000));
    const observed = await observeWorkspaceGit(gitContext, repo, undefined, {
      untrackedCache: createUntrackedLinesCache(),
      untrackedByteBudget: 100,
    });

    // Tracked diff is empty and the untracked count degraded: no +N inflation.
    expect(observed?.diffStats).toEqual({ added: 0, deleted: 0 });
  });

  it('cached files do not consume the byte budget on later scans', async () => {
    await writeFile(join(repo, 'one.txt'), 'line\n'.repeat(50));
    const cache = createUntrackedLinesCache();
    await observeWorkspaceGit(gitContext, repo, undefined, { untrackedCache: cache });

    // Budget smaller than the file: only viable because the count is cached.
    const observed = await observeWorkspaceGit(gitContext, repo, undefined, {
      untrackedCache: cache,
      untrackedByteBudget: 10,
    });
    expect(observed?.diffStats).toEqual({ added: 50, deleted: 0 });
  });

  it('evicts cache entries for files that are no longer untracked', async () => {
    await writeFile(join(repo, 'one.txt'), 'a\n');
    await writeFile(join(repo, 'two.txt'), 'b\n');
    const cache = createUntrackedLinesCache();
    await observeWorkspaceGit(gitContext, repo, undefined, { untrackedCache: cache });
    expect(cache.size).toBe(2);

    await git('add', 'one.txt');
    await observeWorkspaceGit(gitContext, repo, undefined, { untrackedCache: cache });
    expect([...cache.keys()]).toEqual(['two.txt']);
  });
});

async function headOidOf(cwd: string): Promise<string> {
  const { stdout } = await run('git', ['rev-parse', 'HEAD'], { cwd });
  return stdout.trim();
}

// Raw git facts only (spec: Observation): the observer reports config values and
// OIDs verbatim and never interprets breadcrumbs or ref patterns.

describe('observeWorkspaceGit head OID, upstream identity, and PR breadcrumb', () => {
  beforeEach(async () => {
    await git('branch', '-M', 'main');
  });

  it('reports head OID, upstream identity, and the raw breadcrumb', async () => {
    await git('remote', 'add', 'origin', 'https://example.com/acme/app.git');
    await git('config', 'branch.main.remote', 'origin');
    await git('config', 'branch.main.merge', 'refs/heads/main');
    await git('config', 'branch.main.emdash-pr-url', 'https://github.com/acme/app/pull/7');

    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed?.headOid).toBe(await headOidOf(repo));
    expect(observed?.upstream).toEqual({
      remote: 'origin',
      mergeRef: 'refs/heads/main',
      remoteUrl: 'https://example.com/acme/app.git',
    });
    expect(observed?.prBreadcrumb).toBe('https://github.com/acme/app/pull/7');
  });

  it('reports upstream null without tracking config while other fields populate', async () => {
    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed?.branch).toBe('main');
    expect(observed?.headOid).toBe(await headOidOf(repo));
    expect(observed?.upstream).toBeNull();
    expect(observed?.prBreadcrumb).toBeNull();
  });

  it('reports the canonical branch name when a tag has the same name', async () => {
    await git('tag', 'main');

    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed?.branch).toBe('main');
  });

  it('reports the breadcrumb independently of upstream tracking', async () => {
    await git('config', 'branch.main.emdash-pr-url', 'https://github.com/acme/app/pull/9');

    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed?.upstream).toBeNull();
    expect(observed?.prBreadcrumb).toBe('https://github.com/acme/app/pull/9');
  });

  it('degrades remoteUrl to null when the remote does not resolve', async () => {
    await git('config', 'branch.main.remote', 'gone');
    await git('config', 'branch.main.merge', 'refs/heads/main');

    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed?.upstream).toEqual({
      remote: 'gone',
      mergeRef: 'refs/heads/main',
      remoteUrl: null,
    });
  });

  it('matches the branch config literally when the branch name has regex metacharacters', async () => {
    await git('checkout', '-b', 'release/1.2+x');
    await git('config', 'branch.release/1.2+x.emdash-pr-url', 'https://github.com/a/b/pull/3');
    // A decoy the unescaped pattern `1.2+x` would also match.
    await git('config', 'branch.release/1a22x.emdash-pr-url', 'https://github.com/a/b/pull/4');

    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed?.branch).toBe('release/1.2+x');
    expect(observed?.prBreadcrumb).toBe('https://github.com/a/b/pull/3');
  });

  it('nulls upstream and breadcrumb on detached HEAD but still reports headOid', async () => {
    await git('config', 'branch.main.remote', 'origin');
    await git('config', 'branch.main.merge', 'refs/heads/main');
    await git('config', 'branch.main.emdash-pr-url', 'https://github.com/acme/app/pull/7');
    await git('checkout', '--detach');

    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed?.branch).toBeNull();
    expect(observed?.headOid).toBe(await headOidOf(repo));
    expect(observed?.upstream).toBeNull();
    expect(observed?.prBreadcrumb).toBeNull();
  });

  it('serves the remote URL from the per-cycle cache without probing git', async () => {
    // No `origin` remote exists: only the cache can supply this URL.
    await git('config', 'branch.main.remote', 'origin');
    await git('config', 'branch.main.merge', 'refs/heads/main');
    const cache = createRemoteUrlCache();
    cache.set('origin', 'https://cached.example/app.git');

    const observed = await observeWorkspaceGit(gitContext, repo, undefined, {
      remoteUrlCache: cache,
    });

    expect(observed?.upstream?.remoteUrl).toBe('https://cached.example/app.git');
  });
});

describe('observeWorkspaceGitRefs', () => {
  beforeEach(async () => {
    await git('branch', '-M', 'main');
  });

  it('re-reads head OID, upstream, and breadcrumb on a branch switch, carrying dirty state', async () => {
    await git('remote', 'add', 'origin', 'https://example.com/acme/app.git');
    await git('config', 'branch.main.remote', 'origin');
    await git('config', 'branch.main.merge', 'refs/heads/main');
    await git('config', 'branch.main.emdash-pr-url', 'https://github.com/acme/app/pull/7');
    await writeFile(join(repo, 'wip.txt'), 'wip\n');
    const previous = await observeWorkspaceGit(gitContext, repo, undefined, {
      untrackedCache: createUntrackedLinesCache(),
    });
    expect(previous?.upstream).not.toBeNull();
    expect(previous?.dirty).toBe(true);

    // A plain new branch carries no tracking config and no breadcrumb.
    await git('checkout', '-b', 'other');
    const observed = await observeWorkspaceGitRefs(gitContext, repo, previous);

    expect(observed?.branch).toBe('other');
    expect(observed?.headOid).toBe(await headOidOf(repo));
    expect(observed?.upstream).toBeNull();
    expect(observed?.prBreadcrumb).toBeNull();
    // Carried forward from the previous full observation, not re-probed.
    expect(observed?.dirty).toBe(true);
    expect(observed?.diffStats).toEqual(previous?.diffStats);
  });
});

describe('listRepositoryWorktrees', () => {
  it('lists linked worktrees whose paths contain spaces and non-ASCII characters', async () => {
    const worktreesRoot = await realpath(await mkdtemp(join(tmpdir(), 'emdash-wt-list-')));
    const spaced = join(worktreesRoot, 'feature with spaces café');
    const unicode = join(worktreesRoot, '作業 ツリー');
    try {
      await git('worktree', 'add', '-q', '-b', 'feature/spaced', spaced);
      await git('worktree', 'add', '-q', '-b', 'feature/unicode', unicode);
      await git('worktree', 'lock', '--reason', 'offline drive', spaced);

      const listings = await listRepositoryWorktrees(gitContext, repo);
      const byPath = new Map(
        await Promise.all(
          listings.map(async (listing) => [await realpath(listing.path), listing] as const)
        )
      );

      expect(byPath.get(await realpath(repo))).toMatchObject({
        isMain: true,
        locked: false,
        prunable: false,
        adminName: undefined,
      });
      const spacedListing = byPath.get(await realpath(spaced));
      expect(spacedListing).toMatchObject({
        isMain: false,
        branch: 'feature/spaced',
        locked: true,
        prunable: false,
      });
      // The admin name is the relink anchor for a linked worktree.
      expect(spacedListing?.adminName).toEqual(expect.any(String));
      expect(byPath.get(await realpath(unicode))).toMatchObject({
        isMain: false,
        branch: 'feature/unicode',
        locked: false,
        prunable: false,
      });
    } finally {
      await rm(worktreesRoot, { recursive: true, force: true });
    }
  });
});

// A task branch is created with --no-track, so it has no upstream until a push succeeds and
// `ahead` stays null. Deleting it must still be able to say how many commits go with it.
describe('observeWorkspaceGit branch-only commits', () => {
  async function commit(message: string): Promise<void> {
    await git('commit', '--allow-empty', '-m', message);
  }

  beforeEach(async () => {
    await git('branch', '-M', 'main');
    await git('switch', '--no-track', '-c', 'task');
  });

  it('counts the commits of a branch that was never pushed', async () => {
    await commit('one');
    await commit('two');

    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed).toMatchObject({ ahead: null, branchOnlyCommits: 2 });
  });

  it.each([
    ['another branch', ['branch', 'keep']],
    ['a remote-tracking ref', ['update-ref', 'refs/remotes/origin/task', 'HEAD']],
    ['a tag', ['tag', 'keep']],
  ])('does not count commits that %s also holds', async (_holder, args) => {
    await commit('one');
    await git(...args);

    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed?.branchOnlyCommits).toBe(0);
  });

  it('refreshes the count on the ref-only scan', async () => {
    const before = await observeWorkspaceGit(gitContext, repo);
    await commit('one');

    const after = await observeWorkspaceGitRefs(gitContext, repo, before);

    expect(before?.branchOnlyCommits).toBe(0);
    expect(after?.branchOnlyCommits).toBe(1);
  });

  it('is unknown on a detached HEAD', async () => {
    await git('switch', '--detach');

    const observed = await observeWorkspaceGit(gitContext, repo);

    expect(observed?.branchOnlyCommits).toBeNull();
  });
});
