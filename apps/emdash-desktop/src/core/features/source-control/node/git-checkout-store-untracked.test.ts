import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gitContract } from '@emdash/core/runtimes/git/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- binds the store to a real Git runtime over a test Wire connection, as a host serves it (#3442)
import { createGitProcedures, GitRuntime } from '@emdash/core/runtimes/git/node';
import type { IWatchService, WatchEvent } from '@emdash/core/services/fs-watch/api';
import { ok } from '@emdash/shared';
import { cell, expose, flushStateTurn } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SourceControlClientModule from '@core/features/source-control/api/browser/client';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { sourceControlContract } from '../api';
import { GitCheckoutStore } from '../browser/stores/git-checkout-store';

/**
 * The window must never read untracked file content to show the changes list (#3442).
 *
 * A real Git runtime serves a temp repository with large untracked files over a test Wire
 * connection; the store binds to it exactly as it does to a host. Watcher events are
 * simulated through a fake watch service, so the test advances by events, not by time.
 */

const execFileAsync = promisify(execFile);
const SNIFF = 8 * 1024;

const mocks = vi.hoisted(() => ({
  getChangedFiles: vi.fn(),
  readText: vi.fn(),
  readBytes: vi.fn(),
}));

let desktopWire: ReturnType<typeof createDesktopWire> | undefined;

vi.mock('@core/features/source-control/api/browser/client', async (importOriginal) => {
  const actual = await importOriginal<typeof SourceControlClientModule>();
  return { ...actual, getSourceControlClient: async () => desktopWire!.client };
});

vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => ({ fs: { readText: mocks.readText, readBytes: mocks.readBytes } }),
}));

vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => ({ pushRemote: null }),
}));

vi.mock('@core/services/pull-requests/api/client', () => ({
  getPullRequestsRuntimeClient: async () => ({
    getPullRequestsForHead: async () => ok({ prs: [] }),
    refreshPullRequest: async () => ok(undefined),
    refreshRepository: async () => ok(undefined),
  }),
}));

describe('GitCheckoutStore with untracked files', () => {
  let repo: string;
  let watcher: FakeWatchService;
  let reads: Map<string, number>;
  let runtime: GitRuntime;
  let coreWire: ReturnType<typeof createTestWire>;
  let store: GitCheckoutStore;

  beforeEach(async () => {
    repo = await makeRepo();
    watcher = new FakeWatchService();
    reads = new Map();
    mocks.getChangedFiles.mockResolvedValue(ok({ files: [] }));
    runtime = new GitRuntime({
      watcher,
      untrackedStats: {
        onRead: (file, bytes) => reads.set(file, (reads.get(file) ?? 0) + bytes),
      },
    });
    coreWire = createTestWire(gitContract, createGitProcedures(runtime) as never);
    desktopWire = createDesktopWire(coreWire.client as never, repo);
    store = new GitCheckoutStore('project-1', 'workspace-1', repo);
  });

  afterEach(async () => {
    store.dispose();
    await desktopWire?.dispose();
    desktopWire = undefined;
    await coreWire.dispose();
    await runtime.dispose();
    await rm(repo, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('shows host line counts without reading untracked files, and rereads nothing', async () => {
    store.start();
    await waitFor(() => store.unstagedFileChanges.length === 7);

    const additions = Object.fromEntries(
      store.unstagedFileChanges.map((change) => [change.path, change.additions])
    );
    expect(additions).toEqual({
      'note.md': 3,
      'other.md': 1,
      'large.txt': 0,
      'data.bin': 0,
      'mid.bin': 0,
      'huge.bin': 0,
      'src/a.ts': 0,
    });

    // Bytes read on the host: the full small text files, one sniff for everything else.
    expect(reads.get('note.md')).toBe(14);
    expect(reads.get('large.txt')).toBe(SNIFF);
    expect(reads.get('data.bin')).toBe(SNIFF);
    // A binary under the line-count limit costs one sniff too, not its whole size.
    expect(reads.get('mid.bin')).toBe(SNIFF);
    expect(reads.get('huge.bin')).toBe(SNIFF);
    // The window asked for no file content at all.
    expect(mocks.readText).not.toHaveBeenCalled();
    expect(mocks.readBytes).not.toHaveBeenCalled();

    // An agent touches a tracked file; then the watcher reports a gap.
    reads.clear();
    for (const event of [touchEvent, resyncEvent]) {
      const revision = store.statusRevision;
      await event(repo, watcher);
      await waitFor(() => store.statusRevision > revision);
      await settle();
    }
    expect(reads.size).toBe(0);
    expect(mocks.readText).not.toHaveBeenCalled();

    // An untracked file changes: only that file is read again, and its count updates.
    await writeFile(path.join(repo, 'other.md'), 'one\ntwo\n');
    await utimes(path.join(repo, 'other.md'), new Date(), new Date(Date.now() + 10_000));
    watcher.fire(repo, [{ kind: 'update', path: path.join(repo, 'other.md') }]);
    await waitFor(() => changeFor(store, 'other.md')?.additions === 2);
    expect([...reads.keys()]).toEqual(['other.md']);
    expect(mocks.readText).not.toHaveBeenCalled();
  });
});

function changeFor(store: GitCheckoutStore, filePath: string) {
  return store.unstagedFileChanges.find((change) => change.path === filePath);
}

async function touchEvent(repo: string, watcher: FakeWatchService): Promise<void> {
  const file = path.join(repo, 'src', 'a.ts');
  await utimes(file, new Date(), new Date(Date.now() + 5_000));
  watcher.fire(repo, [{ kind: 'update', path: file }]);
}

async function resyncEvent(repo: string, watcher: FakeWatchService): Promise<void> {
  watcher.resync(repo);
}

async function makeRepo(): Promise<string> {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-untracked-store-')));
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: repo });
  await git('init', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test User');
  await execFileAsync('mkdir', ['src'], { cwd: repo });
  await writeFile(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  await git('add', '.');
  await git('commit', '-m', 'init');
  // An unstaged edit, so the tracked side has a change too.
  await writeFile(path.join(repo, 'src', 'a.ts'), 'export const a = 2;\n');

  await writeFile(path.join(repo, 'note.md'), 'one\ntwo\nthree\n');
  await writeFile(path.join(repo, 'other.md'), 'one\n');
  await writeFile(path.join(repo, 'large.txt'), 'line of text\n'.repeat(30_000));
  const binary = Buffer.alloc(2 * 1024 * 1024, 0x41);
  binary[100] = 0;
  await writeFile(path.join(repo, 'data.bin'), binary);
  await writeFile(path.join(repo, 'mid.bin'), binary.subarray(0, 100 * 1024));
  await writeFile(path.join(repo, 'huge.bin'), '');
  await truncate(path.join(repo, 'huge.bin'), 200 * 1024 * 1024);
  return repo;
}

function createDesktopWire(
  core: {
    checkout: { model: { state: (key: unknown, name: string) => { asLiveSource(): never } } };
  },
  repo: string
) {
  const checkoutModel = {
    kind: 'liveModelProvider' as const,
    contract: sourceControlContract.checkout.model,
    resolveState: async (_key: unknown, name: string) =>
      core.checkout.model.state({ checkout: hostPathFromNative(repo) }, name).asLiveSource(),
    runMutation: () => {
      throw new Error('not used');
    },
  };
  return createTestWire(sourceControlContract, {
    repository: {
      model: expose(sourceControlContract.repository.model, {
        refs: cell({ branches: [], tags: [], remoteHeads: [] }),
        remotes: cell({ remotes: [] }),
      }),
      listWorktrees: vi.fn(),
      getDefaultBranch: vi.fn(),
      fetch: { run: vi.fn() },
      fetchPrForReview: { run: vi.fn() },
    },
    checkout: {
      model: checkoutModel,
      getChangedFiles: mocks.getChangedFiles,
      getFile: vi.fn(),
      download: vi.fn(),
      getLog: vi.fn(),
      getCommit: vi.fn(),
      getCommitFiles: vi.fn(),
      blame: vi.fn(),
      push: { run: vi.fn() },
      publish: { run: vi.fn() },
      pull: { run: vi.fn() },
    },
  } as never);
}

/** Records subscriptions and lets the test deliver watcher events and gaps synchronously. */
class FakeWatchService implements IWatchService {
  private readonly subscriptions: {
    root: string;
    onEvents: (events: WatchEvent[]) => void;
    onResync?: () => void;
  }[] = [];

  watch(
    root: string,
    onEvents: (events: WatchEvent[]) => void,
    options?: { onResync?: () => void }
  ) {
    const subscription = { root, onEvents, onResync: options?.onResync };
    this.subscriptions.push(subscription);
    return {
      ready: async () => ok(undefined),
      release: async () => {
        const index = this.subscriptions.indexOf(subscription);
        if (index >= 0) this.subscriptions.splice(index, 1);
      },
    };
  }

  fire(root: string, events: WatchEvent[]): void {
    for (const subscription of this.subscriptions) {
      if (subscription.root === root) subscription.onEvents(events);
    }
  }

  resync(root: string): void {
    for (const subscription of this.subscriptions) {
      if (subscription.root === root) subscription.onResync?.();
    }
  }

  async dispose(): Promise<void> {}
}

/** Lets in-flight Wire turns drain after a condition is met. */
async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushStateTurn();
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 500; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    flushStateTurn();
    if (predicate()) return;
  }
  expect(predicate()).toBe(true);
}
