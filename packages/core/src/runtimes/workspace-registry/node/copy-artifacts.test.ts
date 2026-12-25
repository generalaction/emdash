import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { systemClock } from '@emdash/shared/scheduling';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeCopyArtifacts, nodeCopyWriteOps, type CopyWriteOps } from './copy-artifacts';
import { createRegistryGitContext, type RegistryGitContext } from './git-context';

const gitContext = createRegistryGitContext();

// Unit tests for the copy-artifacts background step (spec: workspace-lifecycle-v2,
// preserved-artifact copy): exactly the gitignored entries named in preservePatterns
// materialize in the new worktree; tracked files are never overwritten; replays after
// a torn copy converge; enumeration scales with the matched set.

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

/**
 * A real git context whose n-th budgeted task (0 is the check-ignore filter, then one per
 * entry) runs `before(n)` first: a cancellation or removal lands exactly between entries.
 */
function contextWithHook(before: (slot: number) => Promise<void> | void): RegistryGitContext {
  const context = createRegistryGitContext();
  const run = context.schedule.run.bind(context.schedule);
  let next = 0;
  context.schedule.run = ((work, task) => {
    const slot = next++;
    return run(work, async () => {
      await before(slot);
      return await task();
    });
  }) as typeof context.schedule.run;
  return context;
}

/** Where staging is removed through an open directory handle, see `pinnedDirectory`. */
const SWAP_AFTER_CHECK_IS_SAFE = process.platform === 'linux';

describe('executeCopyArtifacts', () => {
  let root: string;
  let repoPath: string;
  let worktreePath: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-copy-')));
    repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    git(repoPath, 'init', '--initial-branch=main');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# repo\n');
    await fs.writeFile(path.join(repoPath, '.gitignore'), 'node_modules/\ndist/\n.env*\n*.log\n');
    git(repoPath, 'add', '.');
    git(repoPath, 'commit', '-m', 'initial');

    // Ignored artifacts at several depths, plus tracked and untracked neighbors.
    await fs.mkdir(path.join(repoPath, 'node_modules', 'dep'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'node_modules', 'dep', 'index.js'), 'dep\n');
    await fs.mkdir(path.join(repoPath, 'dist'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'dist', 'out.js'), 'built\n');
    await fs.writeFile(path.join(repoPath, '.env'), 'SECRET=1\n');
    await fs.writeFile(path.join(repoPath, '.env.local'), 'LOCAL=1\n');
    await fs.writeFile(path.join(repoPath, 'debug.log'), 'log\n');
    await fs.writeFile(path.join(repoPath, 'untracked.txt'), 'untracked but not ignored\n');

    worktreePath = path.join(root, 'wt');
    git(repoPath, 'worktree', 'add', '-b', 'copy-test', worktreePath, 'main');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('copies exactly the matched gitignored entries and nothing else', async () => {
    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['.env*', 'dist'],
    });

    expect(outcome.status).toBe('succeeded');
    if (outcome.status !== 'succeeded') return;
    // .env, .env.local, and the dist directory (one entry each) = 3 entries.
    expect(outcome.entries).toBe(3);
    expect(await fs.readFile(path.join(worktreePath, '.env'), 'utf8')).toBe('SECRET=1\n');
    expect(await fs.readFile(path.join(worktreePath, '.env.local'), 'utf8')).toBe('LOCAL=1\n');
    await fs.access(path.join(worktreePath, 'dist', 'out.js'));
    // Non-matched ignored artifacts stay behind.
    await expect(fs.access(path.join(worktreePath, 'node_modules'))).rejects.toThrow();
    await expect(fs.access(path.join(worktreePath, 'debug.log'))).rejects.toThrow();
    // Tracked files stay untouched and git status stays clean.
    expect(git(worktreePath, 'status', '--porcelain')).toBe('');
  });

  it('skips a preserve match inside a submodule, not fatal', async () => {
    const submodule = path.join(root, 'submodule-source');
    await fs.mkdir(submodule);
    git(submodule, 'init', '--initial-branch=main');
    await fs.writeFile(path.join(submodule, '.env'), 'SUBMODULE=1\n');
    git(submodule, 'add', '.env');
    git(submodule, 'commit', '-m', 'submodule');
    git(repoPath, '-c', 'protocol.file.allow=always', 'submodule', 'add', submodule, 'vendor/sub');
    git(repoPath, 'commit', '-m', 'add submodule');

    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['**/.env'],
    });

    expect(outcome.status).toBe('succeeded');
    if (outcome.status !== 'succeeded') return;
    expect(await fs.readFile(path.join(worktreePath, '.env'), 'utf8')).toBe('SECRET=1\n');
    expect(outcome.warnings).toEqual([expect.stringContaining('vendor/sub')]);
  });

  it('copies a preserve match naming an ignored nested clone', async () => {
    const nested = path.join(repoPath, 'tools');
    await fs.mkdir(nested);
    git(nested, 'init', '--initial-branch=main');
    await fs.writeFile(path.join(nested, 'tool.txt'), 'tool\n');
    git(nested, 'add', 'tool.txt');
    git(nested, 'commit', '-m', 'nested clone');
    await fs.appendFile(path.join(repoPath, '.gitignore'), 'tools/\n');
    git(repoPath, 'add', '.gitignore');
    git(repoPath, 'commit', '-m', 'ignore tools clone');

    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['tools'],
    });

    expect(outcome).toMatchObject({ status: 'succeeded', entries: 1, warnings: [] });
    expect(await fs.readFile(path.join(worktreePath, 'tools', 'tool.txt'), 'utf8')).toBe('tool\n');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'copies other entries and reports an unreadable preserved folder failure',
    async () => {
      const unreadable = path.join(repoPath, 'pgdata');
      await fs.mkdir(unreadable);
      await fs.writeFile(path.join(unreadable, 'data'), 'private\n');
      await fs.appendFile(path.join(repoPath, '.gitignore'), 'pgdata/\n');
      git(repoPath, 'add', '.gitignore');
      git(repoPath, 'commit', '-m', 'ignore pgdata');
      await fs.chmod(unreadable, 0o000);

      try {
        const outcome = await executeCopyArtifacts({
          git: gitContext,
          repositoryPath: repoPath,
          worktreePath,
          preservePatterns: ['.env', 'pgdata'],
        });

        expect(outcome.status).toBe('failed');
        expect(await fs.readFile(path.join(worktreePath, '.env'), 'utf8')).toBe('SECRET=1\n');
        expect(outcome.status === 'failed' && outcome.message).toContain('pgdata');
      } finally {
        await fs.chmod(unreadable, 0o700);
      }
    }
  );

  it('early git exit during check-ignore is a failed copy, not a crash', async () => {
    class FakeChild extends EventEmitter {
      readonly stdout = new EventEmitter();
      readonly stderr = new EventEmitter();
      readonly stdin = new EventEmitter() as EventEmitter & { end: (input: string) => void };

      constructor() {
        super();
        this.stdin.end = () => {
          this.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
          queueMicrotask(() => this.emit('close', 128));
        };
      }
    }
    const context = createRegistryGitContext();
    const originalExec = context.exec;
    context.exec = (cwd, options) => {
      const inner = originalExec(cwd, options);
      return { ...inner, spawn: async () => new FakeChild() as never };
    };

    const outcome = await executeCopyArtifacts({
      git: context,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['.env'],
    });

    expect(outcome).toMatchObject({ status: 'failed' });
    expect(outcome.status === 'failed' && outcome.message).toContain('128');
  });

  it('skips with no patterns configured and copies nothing', async () => {
    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: [],
    });
    expect(outcome).toEqual({ status: 'skipped', reason: 'No preservePatterns configured' });
    await expect(fs.access(path.join(worktreePath, '.env'))).rejects.toThrow();
  });

  it('never copies over tracked or merely-untracked files (check-ignore filter)', async () => {
    await fs.writeFile(path.join(repoPath, 'README.md'), '# diverged in source\n');
    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      // Match a tracked file and an untracked-but-not-ignored file explicitly.
      preservePatterns: ['README.md', 'untracked.txt', '.env'],
    });
    expect(outcome.status).toBe('succeeded');
    if (outcome.status !== 'succeeded') return;
    expect(outcome.entries).toBe(1);
    // The tracked README keeps the checkout's content, not the source's divergence.
    expect(await fs.readFile(path.join(worktreePath, 'README.md'), 'utf8')).toBe('# repo\n');
    await expect(fs.access(path.join(worktreePath, 'untracked.txt'))).rejects.toThrow();
    expect(await fs.readFile(path.join(worktreePath, '.env'), 'utf8')).toBe('SECRET=1\n');
  });

  it('rejects escaping and absolute patterns with warnings instead of copying', async () => {
    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['../outside', '/absolute'],
    });
    expect(outcome).toEqual({
      status: 'succeeded',
      engine: 'none',
      entries: 0,
      warnings: [
        'Skipped unsafe preserve pattern "../outside"',
        'Skipped unsafe preserve pattern "/absolute"',
      ],
    });
  });

  it('replays idempotently: existing entries are trusted, missing ones are redone', async () => {
    const first = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['.env', 'dist'],
    });
    expect(first.status).toBe('succeeded');

    // A replayed copy must not clobber divergent workspace state...
    await fs.writeFile(path.join(worktreePath, '.env'), 'SECRET=changed\n');
    // ...and must redo entries that are missing (simulated torn copy), including
    // cleaning up an abandoned staging directory.
    await fs.rm(path.join(worktreePath, 'dist'), { recursive: true });
    await fs.mkdir(path.join(worktreePath, 'dist.emdash-clone-tmp'), { recursive: true });
    await fs.writeFile(path.join(worktreePath, 'dist.emdash-clone-tmp', 'torn'), 'partial\n');

    const second = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['.env', 'dist'],
    });
    expect(second.status).toBe('succeeded');
    if (second.status !== 'succeeded') return;
    expect(second.entries).toBe(2);
    expect(await fs.readFile(path.join(worktreePath, '.env'), 'utf8')).toBe('SECRET=changed\n');
    await fs.access(path.join(worktreePath, 'dist', 'out.js'));
    await expect(fs.access(path.join(worktreePath, 'dist.emdash-clone-tmp'))).rejects.toThrow();
  });

  it('a preserved directory counts as one entry and nested matches ride their parent', async () => {
    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      // Both the directory and a file inside it match; the file rides the directory.
      preservePatterns: ['dist', 'dist/out.js'],
    });
    expect(outcome.status).toBe('succeeded');
    if (outcome.status !== 'succeeded') return;
    expect(outcome.entries).toBe(1);
    await fs.access(path.join(worktreePath, 'dist', 'out.js'));
  });

  it('copies a matched ignored child even when its matched parent is not ignored', async () => {
    await fs.mkdir(path.join(repoPath, 'build'));
    await fs.writeFile(path.join(repoPath, 'build', 'README.md'), 'tracked\n');
    await fs.appendFile(path.join(repoPath, '.gitignore'), 'build/out.js\nbuild-old/\n');
    git(repoPath, 'add', '.gitignore', 'build/README.md');
    git(repoPath, 'commit', '-m', 'track the build directory readme');
    git(worktreePath, 'merge', '--ff-only', 'main');

    await fs.writeFile(path.join(repoPath, 'build', 'out.js'), 'built\n');
    await fs.mkdir(path.join(repoPath, 'build-old'));
    await fs.writeFile(path.join(repoPath, 'build-old', 'out.js'), 'old\n');

    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['build', 'build-old', 'build/out.js'],
    });
    expect(outcome).toMatchObject({ status: 'succeeded', entries: 2, warnings: [] });
    expect(await fs.readFile(path.join(worktreePath, 'build', 'out.js'), 'utf8')).toBe('built\n');
    expect(await fs.readFile(path.join(worktreePath, 'build-old', 'out.js'), 'utf8')).toBe('old\n');
    expect(git(worktreePath, 'status', '--porcelain')).toBe('');
  });

  it('clones symlinks as symlinks, never following them', async () => {
    await fs.symlink('/etc', path.join(repoPath, 'ignored-link'));
    await fs.appendFile(path.join(repoPath, '.gitignore'), 'ignored-link\n');
    git(repoPath, 'add', '.gitignore');
    git(repoPath, 'commit', '-m', 'ignore link');
    // The worktree's .gitignore lags behind; check-ignore runs in the source repo.
    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['ignored-link'],
    });
    expect(outcome.status).toBe('succeeded');
    const stat = await fs.lstat(path.join(worktreePath, 'ignored-link'));
    expect(stat.isSymbolicLink()).toBe(true);
    expect(await fs.readlink(path.join(worktreePath, 'ignored-link'))).toBe('/etc');
  });

  it('preserves a broken external link without dereferencing its target', async () => {
    const target = path.join(root, 'outside-does-not-exist');
    await fs.symlink(target, path.join(repoPath, 'broken-link'));
    await fs.appendFile(path.join(repoPath, '.gitignore'), 'broken-link\n');
    git(repoPath, 'add', '.gitignore');
    git(repoPath, 'commit', '-m', 'ignore broken link');

    const outcome = await executeCopyArtifacts({
      git: gitContext,
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['broken-link'],
    });

    expect(outcome.status).toBe('succeeded');
    const copied = path.join(worktreePath, 'broken-link');
    expect((await fs.lstat(copied)).isSymbolicLink()).toBe(true);
    expect(await fs.readlink(copied)).toBe(target);
    await expect(fs.stat(copied)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('starts no write once cancelled and leaves no partial entry behind', async () => {
    const controller = new AbortController();
    const outcome = await executeCopyArtifacts({
      git: contextWithHook((slot) => {
        if (slot === 2) controller.abort();
      }),
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['.env*', 'dist'],
      signal: controller.signal,
    });

    expect(outcome).toEqual({ status: 'failed', message: 'Cancelled' });
    expect(await fs.readFile(path.join(worktreePath, '.env'), 'utf8')).toBe('SECRET=1\n');
    await expect(fs.access(path.join(worktreePath, '.env.local'))).rejects.toThrow();
    await expect(fs.access(path.join(worktreePath, 'dist'))).rejects.toThrow();
    expect((await fs.readdir(worktreePath)).filter((name) => name.endsWith('-tmp'))).toEqual([]);
  });

  it('never recreates a worktree that was removed while the copy ran', async () => {
    await fs.mkdir(path.join(repoPath, 'packages', 'a', 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'packages', 'a', 'node_modules', 'x.js'), 'x\n');
    const outcome = await executeCopyArtifacts({
      git: contextWithHook(async (slot) => {
        if (slot === 1) await fs.rm(worktreePath, { recursive: true, force: true });
      }),
      repositoryPath: repoPath,
      worktreePath,
      preservePatterns: ['.env', 'packages/a/node_modules'],
    });

    expect(outcome.status).toBe('failed');
    await expect(fs.lstat(worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    // [removal path, entry, failing write operations, which rm call swaps the directory]
    ['stale staging at the start', 'packages/a/node_modules', [], 1],
    ['before the plain-copy fallback', 'packages/a/node_modules', ['cloneTree'], 2],
    ['after a failed plain copy', 'packages/a/node_modules', ['cloneTree', 'copyTree'], 3],
    ['after a failed rename', 'packages/a/node_modules', ['rename'], 2],
    ['after a failed link copy', 'packages/a/debug.log', ['symlink'], 2],
  ] as const)(
    'removes staging %s only in the directory it resolved',
    async (_, entry, failing, swapAt) => {
      await fs.mkdir(path.join(repoPath, 'packages', 'a', 'node_modules'), { recursive: true });
      await fs.writeFile(path.join(repoPath, 'packages', 'a', 'node_modules', 'x.js'), 'x\n');
      await fs.symlink('/etc/hostname', path.join(repoPath, 'packages', 'a', 'debug.log'));
      const name = `${path.basename(entry)}.emdash-clone-tmp`;
      const elsewhere = path.join(root, 'elsewhere');
      await fs.mkdir(path.join(elsewhere, name), { recursive: true });
      await fs.writeFile(path.join(elsewhere, name, 'keep'), 'keep\n');
      const real = nodeCopyWriteOps(systemClock);
      const fail = async () => {
        throw new Error('write failed');
      };
      let removals = 0;
      const ops: CopyWriteOps = {
        ...real,
        ...Object.fromEntries(failing.map((op) => [op, fail])),
        rm: async (target) => {
          // Only Linux removes through the open directory, so only there may the directory be
          // swapped after the check; elsewhere the removal must happen in the resolved one.
          if (++removals === swapAt && SWAP_AFTER_CHECK_IS_SAFE) {
            // The entry's directory is replaced by a link after it was checked.
            const parent = path.join(worktreePath, 'packages', 'a');
            await fs.rename(parent, path.join(worktreePath, 'moved'));
            await fs.symlink(elsewhere, parent);
          }
          await real.rm(target);
        },
      };

      await executeCopyArtifacts({
        git: gitContext,
        repositoryPath: repoPath,
        worktreePath,
        preservePatterns: [entry],
        ops,
      });

      expect(removals).toBeGreaterThanOrEqual(swapAt);
      expect(await fs.readFile(path.join(elsewhere, name, 'keep'), 'utf8')).toBe('keep\n');
      if (!SWAP_AFTER_CHECK_IS_SAFE) {
        await expect(
          fs.lstat(path.join(worktreePath, 'packages', 'a', name))
        ).rejects.toMatchObject({ code: 'ENOENT' });
      }
    }
  );
});
