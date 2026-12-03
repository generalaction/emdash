import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createScope } from '@emdash/shared/concurrency';
import { observe, snapshot } from '@emdash/wire/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGitExec } from '#runtimes/git/node/exec/git-exec';
import { gitPath, hostPath } from '#runtimes/git/node/testing/paths';
import type { IWatchService, WatchHandle } from '#services/fs-watch/api';
import { createNativeWatchService } from '#services/fs-watch/node';
import { GitAllocationGraph } from './allocation-graph';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd });
/** Bounded wait for a watcher event and the debounced re-read it triggers. */
const EVENT_TIMEOUT_MS = 2_000;

/** The native watch service, counting open watches and letting a test await their start. */
function trackedWatcher() {
  const inner = createNativeWatchService();
  const open = new Map<WatchHandle, string>();
  const starts: Promise<unknown>[] = [];
  const watcher: IWatchService = {
    watch(root, onEvents, options) {
      const handle = inner.watch(root, onEvents, options);
      open.set(handle, root);
      starts.push(handle.ready());
      return {
        ready: () => handle.ready(),
        release: async () => {
          open.delete(handle);
          await handle.release();
        },
      };
    },
    dispose: () => inner.dispose(),
  };
  return {
    watcher,
    roots: () => [...open.values()].sort(),
    started: () => Promise.all(starts),
  };
}

describe('a linked worktree created after its repository is watched', () => {
  let dir: string;
  let tracked: ReturnType<typeof trackedWatcher>;
  let graph: GitAllocationGraph;
  const errors: string[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'emdash-linked-watch-'));
    tracked = trackedWatcher();
    errors.length = 0;
    graph = new GitAllocationGraph({
      exec: createGitExec({ cwd: dir, env: process.env }),
      watcher: tracked.watcher,
      idleTtlMs: 0,
      onError: (context, error) => errors.push(`${context}: ${String(error)}`),
    });
  });

  afterEach(async () => {
    await graph.dispose();
    await tracked.watcher.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  /** A repository that has never had a linked worktree: `.git/worktrees/` does not exist. */
  async function createRepository(name = 'repo') {
    const repo = path.join(dir, name);
    await run('git', ['init', '-q', '-b', 'main', repo]);
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await writeFile(path.join(repo, 'a.txt'), 'base\n');
    await git(repo, 'add', 'a.txt');
    await git(repo, 'commit', '-qm', 'init');
    return repo;
  }

  /** Attaches the repository and waits until its watch runs. */
  async function attachRepository(repo: string) {
    const lease = graph.acquireRepository({ repository: hostPath(repo) });
    await lease.ready();
    await tracked.started();
    return lease;
  }

  async function addWorktree(repo: string, name: string) {
    const worktree = path.join(dir, name);
    await git(repo, 'worktree', 'add', '-q', '-b', name, worktree);
    const lease = graph.acquireCheckout({ checkout: hostPath(worktree) });
    const checkout = await lease.ready();
    await tracked.started();
    const scope = createScope();
    const staged = checkout.fileContent(
      { path: gitPath('a.txt'), source: { kind: 'index' } },
      scope
    );
    const head = checkout.state('head');
    observe(staged, () => {}, { scope });
    observe(head, () => {}, { scope });
    await vi.waitFor(() => expect(snapshot(staged).value).toMatchObject({ content: 'base\n' }));
    await vi.waitFor(() => expect(snapshot(head).value).toMatchObject({ kind: 'branch' }));
    return {
      worktree,
      staged: () => (snapshot(staged).value as { content?: string } | undefined)?.content,
      head: () => snapshot(head).value?.kind,
      async close() {
        await scope.dispose();
        await lease.release();
      },
    };
  }

  async function stage(worktree: string, content: string) {
    await writeFile(path.join(worktree, 'a.txt'), content);
    await git(worktree, 'add', 'a.txt');
  }

  it('sees index and HEAD changes made outside the app within two seconds', async () => {
    // Three repositories: the watcher sometimes does pick up the new folder on its own.
    for (const name of ['one', 'two', 'three']) {
      const repo = await createRepository(name);
      const repository = await attachRepository(repo);
      const task = await addWorktree(repo, `${name}-task`);
      await stage(task.worktree, `staged ${name}\n`);
      await vi.waitFor(() => expect(task.staged()).toBe(`staged ${name}\n`), {
        timeout: EVENT_TIMEOUT_MS,
      });
      // Detaching writes only the worktree's own HEAD, not a branch in the shared folder.
      await git(task.worktree, 'switch', '-q', '--detach');
      await vi.waitFor(() => expect(task.head()).toBe('detached'), { timeout: EVENT_TIMEOUT_MS });
      await task.close();
      await repository.release();
    }
  });

  it('sees staged changes in many worktrees and releases every watch', async () => {
    const repo = await createRepository();
    const repository = await attachRepository(repo);
    const before = tracked.roots();
    const tasks = [];
    for (let i = 0; i < 8; i += 1) tasks.push(await addWorktree(repo, `task-${i}`));
    for (const [i, task] of tasks.entries()) await stage(task.worktree, `staged ${i}\n`);
    for (const [i, task] of tasks.entries()) {
      await vi.waitFor(() => expect(task.staged()).toBe(`staged ${i}\n`), {
        timeout: EVENT_TIMEOUT_MS,
      });
    }
    for (const task of tasks) await task.close();
    await vi.waitFor(() => expect(tracked.roots()).toEqual(before));
    await repository.release();
    await vi.waitFor(() => expect(tracked.roots()).toEqual([]));
  });

  it('keeps working when a worktree is removed, pruned or replaced while open', async () => {
    const repo = await createRepository();
    const repository = await attachRepository(repo);
    const removed = await addWorktree(repo, 'removed');
    const pruned = await addWorktree(repo, 'pruned');
    const replaced = await addWorktree(repo, 'replaced');
    await git(repo, 'worktree', 'remove', '--force', removed.worktree);
    await rm(pruned.worktree, { recursive: true, force: true });
    await git(repo, 'worktree', 'prune');
    // Replaced: the same path and Git folder name, recreated while the checkout is still open.
    await git(repo, 'worktree', 'remove', '--force', replaced.worktree);
    await git(repo, 'worktree', 'add', '-q', replaced.worktree, 'replaced');
    await stage(replaced.worktree, 'replaced\n');
    await vi.waitFor(() => expect(replaced.staged()).toBe('replaced\n'), {
      timeout: EVENT_TIMEOUT_MS,
    });
    await removed.close();
    await pruned.close();
    await replaced.close();
    await repository.release();
    await vi.waitFor(() => expect(tracked.roots()).toEqual([]));
    // A refresh in a deleted folder may fail and is reported; the watches themselves do not fail.
    expect(errors.filter((error) => error.startsWith('watch '))).toEqual([]);
  });
});
