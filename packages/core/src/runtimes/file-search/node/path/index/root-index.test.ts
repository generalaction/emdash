import { mkdtemp, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { retrySchedules } from '@emdash/shared/scheduling';
import { deferred, ManualClock } from '@emdash/shared/testing';
import { observe, peek, type Readable } from '@emdash/wire/state';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SEARCH_EXCLUDE, ExclusionPolicy } from '#primitives/exclusion-policy/api';
import type { PortableRelativePath } from '#primitives/path/api';
import type { PathSearchHit, PathSearchInput } from '#runtimes/file-search/api';
import type { IWatchService, WatchEvent, WatchHandle, WatchOptions } from '#services/fs-watch/api';
import { hostAbsolutePathFromNative } from '../../native-paths';
import { SqliteFileSearchStore } from '../../storage/sqlite-file-search-store';
import { fileSearchStore } from '../../storage/store';
import { relativePath, tempDirectoryIgnoresLetterCase } from '../../testing/paths';
import { searchRootPaths } from '../root-path-search';
import type {
  PathIndexBuild,
  PathIndexEntry,
  PathIndexPatch,
  PathIndexStore,
} from './path-index-store';
import { RootIndex } from './root-index';
import { NodePathScanner, type PathScanner, type PathScanOptions } from './scanner';

const cleanups: Array<() => void | Promise<void>> = [];
const ignoresLetterCase = tempDirectoryIgnoresLetterCase();

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('RootIndex', () => {
  it('publishes a full scan and translates file and directory watch signals into patches', async () => {
    const rootPath = await createRoot();
    await mkdir(path.join(rootPath, 'src'));
    await writeFile(path.join(rootPath, 'src', 'old.ts'), 'old');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService();
    const scope = createScope({ label: 'root-index-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner: new NodePathScanner(),
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());

    await index.reconcile();
    expect(hits(store)).toEqual([
      { path: 'src', kind: 'directory' },
      { path: 'src/old.ts', kind: 'file' },
    ]);

    await rm(path.join(rootPath, 'src'), { recursive: true });
    watcher.emit([{ kind: 'delete', path: path.join(rootPath, 'src') }]);
    await eventually(() => expect(hits(store)).toEqual([]));

    await mkdir(path.join(rootPath, 'lib'));
    await writeFile(path.join(rootPath, 'lib', 'new.ts'), 'new');
    watcher.emit([{ kind: 'create', path: path.join(rootPath, 'lib') }]);
    await eventually(() =>
      expect(hits(store)).toEqual([
        { path: 'lib', kind: 'directory' },
        { path: 'lib/new.ts', kind: 'file' },
      ])
    );
  });

  it('applies the root exclusion policy during full scans', async () => {
    const rootPath = await createRoot();
    await mkdir(path.join(rootPath, 'src'));
    await mkdir(path.join(rootPath, 'generated'));
    await writeFile(path.join(rootPath, 'src', 'app.ts'), 'app');
    await writeFile(path.join(rootPath, 'generated', 'client.ts'), 'generated');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService();
    const scope = createScope({ label: 'root-index-exclusions-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner: new NodePathScanner(),
      exclusions: new ExclusionPolicy(['generated'], { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());

    await index.reconcile();

    expect(hits(store)).toEqual([
      { path: 'src', kind: 'directory' },
      { path: 'src/app.ts', kind: 'file' },
    ]);
  });

  it('does not scan or write update-only batches once the index is healthy', async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'changed.ts'), 'before');
    const delegate = createStore();
    const root = delegate.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const store = new RecordingPatchStore(delegate);
    const watcher = new FakeWatchService();
    const scanner = new RecordingScanner();
    const scope = createScope({ label: 'root-index-update-only-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());
    // Attach before the first scan so no gap-closing rescan interferes with counts.
    await reaches(index.watcherHealthChanges, scope, (health) => health === 'live');
    await index.reconcile();

    await writeFile(path.join(rootPath, 'changed.ts'), 'after');
    await writeFile(path.join(rootPath, 'created.ts'), 'new');
    watcher.emit([{ kind: 'update', path: path.join(rootPath, 'changed.ts') }]);
    watcher.emit([{ kind: 'create', path: path.join(rootPath, 'created.ts') }]);
    await eventually(() =>
      expect(hits(delegate)).toEqual([
        { path: 'changed.ts', kind: 'file' },
        { path: 'created.ts', kind: 'file' },
      ])
    );

    // The second spelling asks the disk whether it ignores letter case.
    expect(scanner.scans).toEqual(['', 'created.ts', 'Created.ts']);
    expect(store.appliedPatches).toEqual([
      [
        ...(ignoresLetterCase ? [{ kind: 'delete-case-variants', path: 'created.ts' }] : []),
        { kind: 'upsert', entry: { path: 'created.ts', kind: 'file' } },
      ],
    ]);
  });

  it('uses an update-only batch to recover a failed index without patching it first', async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'changed.ts'), 'contents');
    const delegate = createStore();
    const root = delegate.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const store = new RecordingPatchStore(delegate);
    const watcher = new FakeWatchService();
    const failure = Object.assign(new Error('scan unavailable'), { code: 'EIO' });
    const scanner = new ControllableFullScanner(failure);
    const clock = new ManualClock();
    const scope = createScope({ label: 'root-index-update-recovery-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      clock,
    });
    cleanups.push(() => scope.dispose());
    // Attach before the first scan so no gap-closing rescan interferes with counts.
    await reaches(index.watcherHealthChanges, scope, (health) => health === 'live');
    await index.reconcile();

    scanner.failNextFullScan();
    await expect(index.reconcile()).rejects.toBe(failure);
    watcher.emit([{ kind: 'update', path: path.join(rootPath, 'changed.ts') }]);
    await reaches(index.statusChanges, scope, (status) => status.kind === 'ready');

    expect(scanner.scans).toEqual(['', '', '']);
    expect(store.appliedPatches).toEqual([]);
  });

  it('recovers a failed index after a create event', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService();
    const failure = Object.assign(new Error('scan unavailable'), { code: 'EIO' });
    const scanner = new FailOnceScanner(failure);
    const scope = createScope({ label: 'root-index-create-recovery-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());

    await reaches(index.watcherHealthChanges, scope, (health) => health === 'live');
    await expect(index.reconcile()).rejects.toBe(failure);
    watcher.emit([{ kind: 'create', path: path.join(rootPath, 'created.ts') }]);
    await eventually(() => expect(index.status).toEqual({ kind: 'ready' }));

    expect(scanner.fullScans).toBe(2);
  });

  it('fully reconciles after the watcher reports a possible event gap', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService();
    const clock = new ManualClock();
    const scope = createScope({ label: 'root-index-resync-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner: new NodePathScanner(),
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      clock,
    });
    cleanups.push(() => scope.dispose());
    await index.reconcile();

    await writeFile(path.join(rootPath, 'unreported.ts'), 'new');
    watcher.resync();
    await eventuallyAdvancing(clock, () =>
      expect(hits(store)).toEqual([{ path: 'unreported.ts', kind: 'file' }])
    );
  });
  it('applies watcher patches observed while an unpublished generation is still scanning', async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'before.ts'), 'before');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService();
    const scanner = new SnapshotPausingScanner();
    const scope = createScope({ label: 'root-index-buffer-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());

    const reconcile = index.reconcile();
    await scanner.fullScanStarted.promise;
    await writeFile(path.join(rootPath, 'during.ts'), 'during');
    watcher.emit([{ kind: 'create', path: path.join(rootPath, 'during.ts') }]);
    await scanner.subtreeScanCompleted.promise;
    scanner.resumeFullScan.resolve();
    await reconcile;

    expect(hits(store)).toEqual([
      { path: 'before.ts', kind: 'file' },
      { path: 'during.ts', kind: 'file' },
    ]);
  });

  it('coalesces concurrent reconciliation callers onto one scan', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const scanner = new BlockingFullScanner();
    const scope = createScope({ label: 'root-index-coalescing-test' });
    const index = new RootIndex({
      root,
      store,
      watcher: new FakeWatchService(),
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());

    const first = index.reconcile();
    await scanner.started.promise;
    const second = index.reconcile();
    expect(scanner.fullScans).toBe(1);

    scanner.resume.resolve();
    await Promise.all([first, second]);
    expect(index.status).toEqual({ kind: 'ready' });
  });

  it('coalesces rebuild requests during a rebuild into one follow-up after the cooldown', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService();
    const scanner = new FirstScanPausingScanner();
    const clock = new ManualClock();
    const scope = createScope({ label: 'root-index-coalesced-follow-up-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      clock,
    });
    cleanups.push(() => scope.dispose());

    const reconcile = index.reconcile();
    await scanner.firstStarted.promise;
    await clock.advanceBy(1_000);
    watcher.resync();
    watcher.resync();
    watcher.resync();
    scanner.resumeFirst.resolve();
    await reconcile;
    expect(scanner.fullScans).toBe(1);

    // The rebuild took 1 s, so the single follow-up may start no sooner than 4 s after it ended.
    await clock.advanceBy(3_999);
    expect(scanner.fullScans).toBe(1);
    await clock.advanceBy(1);
    await eventually(() => expect(scanner.fullScans).toBe(2));
    await eventually(() => expect(index.status).toEqual({ kind: 'ready' }));
    await clock.advanceBy(60_000);
    expect(scanner.fullScans).toBe(2);
  });

  it('keeps answering searches from the previous generation while a rebuild runs', async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'kept.ts'), 'kept');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const scanner = new SecondScanPausingScanner();
    const scope = createScope({ label: 'root-index-search-during-rebuild-test' });
    const index = new RootIndex({
      root,
      store,
      watcher: new FakeWatchService(),
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());
    await index.reconcile();

    const rebuild = index.reconcile();
    await scanner.secondStarted.promise;
    const registered = { record: root, index, scope, exclusionsFingerprint: '[]' };
    expect(index.status).toEqual({ kind: 'ready' });
    expect(searchRootPaths(registered, searchInput(rootPath, 'kept'), store)).toEqual(
      ok({ hits: [{ path: 'kept.ts', kind: 'file' }] })
    );

    scanner.resumeSecond.resolve();
    await rebuild;
    expect(index.status).toEqual({ kind: 'ready' });
  });

  it("serves a previous session's generation while this session's first build runs", async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'kept.ts'), 'kept');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const previous = createScope({ label: 'root-index-previous-session' });
    await new RootIndex({
      root,
      store,
      watcher: new FakeWatchService(),
      scanner: new NodePathScanner(),
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope: previous,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    }).reconcile();
    await previous.dispose();

    const scanner = new BlockingFullScanner();
    const scope = createScope({ label: 'root-index-next-session' });
    const index = new RootIndex({
      root,
      store,
      watcher: new FakeWatchService(),
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());
    const build = index.reconcile();
    await scanner.started.promise;

    const registered = { record: root, index, scope, exclusionsFingerprint: '[]' };
    expect(index.status).toEqual({ kind: 'building' });
    expect(searchRootPaths(registered, searchInput(rootPath, 'kept'), store)).toEqual(
      ok({ hits: [{ path: 'kept.ts', kind: 'file' }] })
    );
    scanner.resume.resolve();
    await build;
  });

  it("hides a previous generation's paths that the current exclusions exclude", async () => {
    const rootPath = await createRoot();
    await mkdir(path.join(rootPath, 'src'));
    await mkdir(path.join(rootPath, 'generated'));
    await writeFile(path.join(rootPath, 'src', 'app.ts'), 'app');
    await writeFile(path.join(rootPath, 'generated', 'client.ts'), 'client');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const previous = createScope({ label: 'root-index-before-exclusion' });
    await new RootIndex({
      root,
      store,
      watcher: new FakeWatchService(),
      scanner: new NodePathScanner(),
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope: previous,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    }).reconcile();
    await previous.dispose();

    const scanner = new BlockingFullScanner();
    const scope = createScope({ label: 'root-index-after-exclusion' });
    const index = new RootIndex({
      root,
      store,
      watcher: new FakeWatchService(),
      scanner,
      exclusions: new ExclusionPolicy(['generated'], { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());
    const build = index.reconcile();
    await scanner.started.promise;

    const registered = { record: root, index, scope, exclusionsFingerprint: '[]' };
    expect(searchRootPaths(registered, searchInput(rootPath, '.ts'), store)).toEqual(
      ok({ hits: [{ path: 'src/app.ts', kind: 'file' }] })
    );
    scanner.resume.resolve();
    await build;
  });

  it('answers index-not-ready while a first build runs with no earlier generation', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const scanner = new BlockingFullScanner();
    const scope = createScope({ label: 'root-index-first-build' });
    const index = new RootIndex({
      root,
      store,
      watcher: new FakeWatchService(),
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());
    const build = index.reconcile();
    await scanner.started.promise;

    const registered = { record: root, index, scope, exclusionsFingerprint: '[]' };
    expect(searchRootPaths(registered, searchInput(rootPath, 'kept'), store)).toMatchObject({
      success: false,
      error: { type: 'index-not-ready' },
    });
    scanner.resume.resolve();
    await build;
  });

  it('ignores an event that arrives before the root has any generation', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService();
    const scanner = new RecordingScanner();
    const clock = new ManualClock();
    const errors: string[] = [];
    const scope = createScope({ label: 'root-index-event-before-generation' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      clock,
      onError: (context) => errors.push(context),
    });
    cleanups.push(() => scope.dispose());
    await reaches(index.watcherHealthChanges, scope, (health) => health === 'live');

    await writeFile(path.join(rootPath, 'early.ts'), 'early');
    watcher.emit([{ kind: 'create', path: path.join(rootPath, 'early.ts') }]);
    await eventually(() => expect(scanner.scans).toEqual(['early.ts', 'Early.ts']));
    await new Promise((resolve) => setImmediate(resolve));
    expect(index.status).toEqual({ kind: 'building' });
    expect(errors).toEqual([]);

    await index.reconcile();
    await clock.advanceBy(60 * 60_000);
    expect(scanner.scans.filter((scan) => scan === '')).toHaveLength(1);
    expect(hits(store)).toEqual([{ path: 'early.ts', kind: 'file' }]);
  });

  it('caps the follow-up cooldown after a very long build', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService();
    const scanner = new FirstScanPausingScanner();
    const clock = new ManualClock();
    const scope = createScope({ label: 'root-index-cooldown-cap' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      clock,
    });
    cleanups.push(() => scope.dispose());

    const build = index.reconcile();
    await scanner.firstStarted.promise;
    await clock.advanceBy(60 * 60_000);
    watcher.resync();
    scanner.resumeFirst.resolve();
    await build;

    // Four times a one-hour build would be four hours; the cap is 30 minutes.
    await clock.advanceBy(30 * 60_000 - 1);
    expect(scanner.fullScans).toBe(1);
    await clock.advanceBy(1);
    await eventually(() => expect(scanner.fullScans).toBe(2));
  });

  it('discards a failed build and can publish a later recovery scan', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const failure = Object.assign(new Error('scan unavailable'), { code: 'EIO' });
    const scanner = new FailOnceScanner(failure);
    const scope = createScope({ label: 'root-index-recovery-test' });
    const index = new RootIndex({
      root,
      store,
      watcher: new FakeWatchService(),
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    cleanups.push(() => scope.dispose());

    await expect(index.reconcile()).rejects.toBe(failure);
    expect(index.status).toMatchObject({
      kind: 'failed',
      failure: { expected: { type: 'io' } },
    });

    await expect(index.reconcile()).resolves.toBeUndefined();
    expect(scanner.fullScans).toBe(2);
    expect(index.status).toEqual({ kind: 'ready' });
  });

  it('publishes a searchable generation when watcher attachment fails', async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'app.ts'), 'app');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService(err(new Error('watch worker overloaded')));
    const scope = createScope({ label: 'root-index-watch-failure-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner: new NodePathScanner(),
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      watchRetrySchedule: retrySchedules.never(),
    });
    cleanups.push(() => scope.dispose());

    await index.reconcile();

    expect(index.status).toEqual({ kind: 'ready' });
    expect(hits(store)).toEqual([{ path: 'app.ts', kind: 'file' }]);
    await reaches(index.watcherHealthChanges, scope, (health) => health === 'degraded');
    expect(watcher.releaseCount).toBe(1);
  });

  it('publishes a searchable generation while watcher readiness is still pending', async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'app.ts'), 'app');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    let watchStarts = 0;
    const scope = createScope({ label: 'root-index-watch-pending-test' });
    const index = new RootIndex({
      root,
      store,
      watcher: new FakeWatchService('pending'),
      scanner: new NodePathScanner(),
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => {
        watchStarts += 1;
        return operation();
      },
    });
    cleanups.push(() => scope.dispose());

    await index.reconcile();

    expect(index.status).toEqual({ kind: 'ready' });
    expect(hits(store)).toEqual([{ path: 'app.ts', kind: 'file' }]);
    expect(peek(index.watcherHealthChanges)).toBe('attaching');
    expect(watchStarts).toBe(1);
  });

  it('recovers with a fresh handle and closes the event gap with one follow-up rebuild', async () => {
    const rootPath = await createRoot();
    await mkdir(path.join(rootPath, 'src'));
    await writeFile(path.join(rootPath, 'src', 'gone.ts'), 'gone');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const secondReady = deferred<Result<void, unknown>>();
    const watcher = new FakeWatchService(err(new Error('transient failure')), secondReady.promise);
    const scanner = new RecordingScanner();
    const clock = new ManualClock();
    const scope = createScope({ label: 'root-index-watch-recovery-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      watchRetrySchedule: retrySchedules.fixed(0, 5),
      degradedPollMs: 60_000,
      clock,
    });
    cleanups.push(() => scope.dispose());

    await index.reconcile();
    await reaches(index.watcherHealthChanges, scope, (health) => health === 'degraded');
    expect(watcher.releaseCount).toBe(1);

    // Changes the unattached watcher never reported.
    await rm(path.join(rootPath, 'src', 'gone.ts'));
    await mkdir(path.join(rootPath, 'lib'));
    await writeFile(path.join(rootPath, 'lib', 'missed.ts'), 'missed');
    await eventuallyAdvancing(clock, () => expect(watcher.watchCount).toBe(2), 0);
    secondReady.resolve(ok(undefined));
    await reaches(index.watcherHealthChanges, scope, (health) => health === 'live');

    await eventuallyAdvancing(clock, () =>
      expect(hits(store)).toEqual([
        { path: 'lib', kind: 'directory' },
        { path: 'lib/missed.ts', kind: 'file' },
        { path: 'src', kind: 'directory' },
      ])
    );
    expect(scanner.scans.filter((scan) => scan === '')).toHaveLength(2);
    expect(index.status).toEqual({ kind: 'ready' });
  });

  it('does not retry watcher attachment for a definitively missing root', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const failure = Object.assign(new Error('watch root disappeared'), { code: 'ENOENT' });
    const watcher = new FakeWatchService(err(failure), ok(undefined));
    const scope = createScope({ label: 'root-index-watch-permanent-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner: new NodePathScanner(),
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      watchRetrySchedule: retrySchedules.fixed(0, 5),
      degradedPollMs: 1,
    });
    cleanups.push(() => scope.dispose());

    await index.reconcile();
    await reaches(index.watcherHealthChanges, scope, (health) => health === 'degraded');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(watcher.watchCount).toBe(1);
  });

  it('keeps a degraded root fresh through bounded polling', async () => {
    const rootPath = await createRoot();
    await writeFile(path.join(rootPath, 'early.ts'), 'early');
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService(err(new Error('watch worker overloaded')));
    const clock = new ManualClock();
    const scope = createScope({ label: 'root-index-degraded-poll-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner: new NodePathScanner(),
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      watchRetrySchedule: retrySchedules.never(),
      degradedPollMs: 5,
      clock,
    });
    cleanups.push(() => scope.dispose());

    await index.reconcile();
    expect(hits(store)).toEqual([{ path: 'early.ts', kind: 'file' }]);

    await writeFile(path.join(rootPath, 'late.ts'), 'late');
    await eventuallyAdvancing(clock, () =>
      expect(hits(store)).toEqual([
        { path: 'early.ts', kind: 'file' },
        { path: 'late.ts', kind: 'file' },
      ])
    );
  });

  it('backs off the degraded poll after each full rebuild', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const scanner = new RecordingScanner();
    const publishes = new PublishCountingStore(store);
    const clock = new ManualClock();
    const scope = createScope({ label: 'root-index-degraded-backoff-test' });
    const index = new RootIndex({
      root,
      store: publishes,
      watcher: new FakeWatchService(err(new Error('watch worker overloaded'))),
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      watchRetrySchedule: retrySchedules.never(),
      degradedPollMs: 1_000,
      clock,
    });
    cleanups.push(() => scope.dispose());
    await index.reconcile();
    await reaches(index.watcherHealthChanges, scope, (health) => health === 'degraded');
    const fullScans = () => scanner.scans.filter((scan) => scan === '').length;

    // Polls at 1 s, then 2 s and 4 s later; each check waits for that build to publish.
    for (const [advanceMs, expected] of [
      [999, 1],
      [1, 2],
      [1_999, 2],
      [1, 3],
      [3_999, 3],
      [1, 4],
    ] as const) {
      await clock.advanceBy(advanceMs);
      await eventually(() => expect(publishes.count).toBe(expected));
      expect(fullScans()).toBe(expected);
    }
  });
  it('cancels active work and ignores later watcher events after disposal', async () => {
    const rootPath = await createRoot();
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const watcher = new FakeWatchService();
    const scanner = new DisposalBlockingScanner();
    const scope = createScope({ label: 'root-index-disposal-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });

    const reconcile = index.reconcile();
    void reconcile.catch(() => {});
    await scanner.started.promise;
    await scope.dispose(new Error('test disposal'));

    await expect(reconcile).rejects.toThrow('test disposal');
    await expect(index.reconcile()).rejects.toThrow('disposed');
    watcher.emit([{ kind: 'update', path: path.join(rootPath, 'after.ts') }]);
    expect(watcher.releaseCount).toBe(1);
  });

  it('marks the index degraded before attempting watcher-patch recovery', async () => {
    const rootPath = await createRoot();
    const delegate = createStore();
    const root = delegate.upsertRoot({ rootKey: 'root-key', rootPath }).root;
    const failure = Object.assign(new Error('patch storage unavailable'), { code: 'SQLITE_BUSY' });
    const store = new PatchFailingStore(delegate, failure);
    const watcher = new FakeWatchService();
    const scanner = new RecoveryPausingScanner();
    const clock = new ManualClock();
    const scope = createScope({ label: 'root-index-degraded-test' });
    const index = new RootIndex({
      root,
      store,
      watcher,
      scanner,
      exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
      clock,
    });
    cleanups.push(() => scope.dispose());
    // Attach before the first scan so the blocking scanner only sees the recovery scan.
    await reaches(index.watcherHealthChanges, scope, (health) => health === 'live');
    await index.reconcile();

    await writeFile(path.join(rootPath, 'new.ts'), 'new');
    watcher.emit([{ kind: 'create', path: path.join(rootPath, 'new.ts') }]);
    await scanner.recoveryStarted.promise;

    expect(index.status).toEqual({
      kind: 'failed',
      failure: { expected: expect.objectContaining({ type: 'io', message: failure.message }) },
    });
  });
});

const letterCaseRenames = [
  { title: 'a folder', from: 'Foo', to: 'foo', files: ['Foo/a.ts', 'Foo/Bar/b.ts', 'keep.ts'] },
  { title: 'a nested folder', from: 'src/Foo', to: 'src/foo', files: ['src/Foo/Bar/a.ts'] },
  { title: 'a file', from: 'Foo.ts', to: 'foo.ts', files: ['Foo.ts', 'keep.ts'] },
] as const;

const renameReports = [
  { title: 'the old name then the new name', kinds: ['old', 'new'] },
  { title: 'the new name then the old name', kinds: ['new', 'old'] },
  { title: 'the new name only', kinds: ['new'] },
  { title: 'the old name only', kinds: ['old'] },
  { title: 'each name in its own batch', kinds: ['old', 'pause', 'new'] },
] as const;

describe.each([
  { disk: 'an emulated disk', createScanner: () => new LetterCaseBlindScanner() },
  ...(ignoresLetterCase
    ? [{ disk: 'this disk', createScanner: () => new RecordingScanner() }]
    : []),
])('RootIndex on $disk that ignores letter case', ({ createScanner }) => {
  describe.each(letterCaseRenames)('after renaming $title', ({ from, to, files }) => {
    it.each(renameReports)('holds only the new spelling when told $title', async ({ kinds }) => {
      const rootPath = await createRoot();
      await writeFiles(rootPath, files);
      const { store, watcher, scanner, index } = await startIndex(rootPath, createScanner());
      expect(sortedHits(store)).toEqual(treeOf(files));

      await rename(path.join(rootPath, from), path.join(rootPath, to));
      let batch: WatchEvent[] = [];
      for (const kind of kinds) {
        if (kind === 'old') batch.push({ kind: 'delete', path: path.join(rootPath, from) });
        if (kind === 'new') batch.push({ kind: 'create', path: path.join(rootPath, to) });
        if (kind !== 'pause') continue;
        watcher.emit(batch);
        batch = [];
      }
      watcher.emit(batch);

      const renamed = files.map((file) =>
        file.startsWith(from) ? to + file.slice(from.length) : file
      );
      await eventually(() => expect(sortedHits(store)).toEqual(treeOf(renamed)));
      // Patches alone got there: the index never failed over to a rebuild.
      expect(index.status.kind).toBe('ready');
      expect(scanner.scans.filter((scanned) => scanned === '')).toEqual(['']);
    });
  });

  it('walks a renamed folder once when both of its names are reported', async () => {
    const rootPath = await createRoot();
    await writeFiles(rootPath, ['Foo/a.ts']);
    const delegate = createStore();
    const store = new RecordingPatchStore(delegate);
    const { watcher } = await startIndex(rootPath, createScanner(), store, delegate);

    await rename(path.join(rootPath, 'Foo'), path.join(rootPath, 'foo'));
    watcher.emit([
      { kind: 'delete', path: path.join(rootPath, 'Foo') },
      { kind: 'create', path: path.join(rootPath, 'foo') },
    ]);

    await eventually(() => expect(sortedHits(delegate)).toEqual(treeOf(['foo/a.ts'])));
    expect(store.appliedPatches).toEqual([
      [
        { kind: 'delete-subtree', path: 'Foo' },
        { kind: 'delete-case-variants', path: 'foo' },
        {
          kind: 'replace-subtree',
          path: 'foo',
          entries: [
            { path: 'foo', kind: 'directory' },
            { path: 'foo/a.ts', kind: 'file' },
          ],
        },
      ],
    ]);
  });
});

describe.skipIf(ignoresLetterCase)('RootIndex on a disk that tells letter case apart', () => {
  it('keeps entries that differ only in letter case side by side', async () => {
    const rootPath = await createRoot();
    const files = ['Foo/a.ts', 'foo/b.ts', 'Note.ts', 'note.ts'];
    await writeFiles(rootPath, files);
    const delegate = createStore();
    const store = new RecordingPatchStore(delegate);
    const { watcher } = await startIndex(rootPath, new NodePathScanner(), store, delegate);
    expect(sortedHits(delegate)).toEqual(treeOf(files));

    await writeFiles(rootPath, ['Foo/c.ts', 'foo/d.ts']);
    watcher.emit([
      { kind: 'create', path: path.join(rootPath, 'Foo') },
      { kind: 'create', path: path.join(rootPath, 'foo') },
      { kind: 'create', path: path.join(rootPath, 'Note.ts') },
      { kind: 'create', path: path.join(rootPath, 'note.ts') },
    ]);
    await eventually(() =>
      expect(sortedHits(delegate)).toEqual(treeOf([...files, 'Foo/c.ts', 'foo/d.ts']))
    );
    expect(store.appliedPatches.flat().map((patch) => patch.kind)).not.toContain(
      'delete-case-variants'
    );

    await rm(path.join(rootPath, 'foo'), { recursive: true });
    await rm(path.join(rootPath, 'Note.ts'));
    watcher.emit([
      { kind: 'delete', path: path.join(rootPath, 'foo') },
      { kind: 'delete', path: path.join(rootPath, 'Note.ts') },
    ]);
    await eventually(() =>
      expect(sortedHits(delegate)).toEqual(treeOf(['Foo/a.ts', 'Foo/c.ts', 'note.ts']))
    );
  });

  it('replaces a folder renamed by letter case when both names are reported', async () => {
    const rootPath = await createRoot();
    await writeFiles(rootPath, ['Foo/a.ts']);
    const { store, watcher } = await startIndex(rootPath, new NodePathScanner());

    await rename(path.join(rootPath, 'Foo'), path.join(rootPath, 'foo'));
    watcher.emit([
      { kind: 'delete', path: path.join(rootPath, 'Foo') },
      { kind: 'create', path: path.join(rootPath, 'foo') },
    ]);

    await eventually(() => expect(sortedHits(store)).toEqual(treeOf(['foo/a.ts'])));
  });
});

/**
 * Scans a real directory the way a host that ignores letter case does: any spelling of a name
 * finds the entry, and paths come back under the names the directory stores.
 */
class LetterCaseBlindScanner implements PathScanner {
  readonly scans: PortableRelativePath[] = [];
  private readonly delegate = new NodePathScanner();

  async *scan(
    rootPath: string,
    relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    this.scans.push(relativeRoot);
    const stored: string[] = [];
    for (const part of relativeRoot === '' ? [] : relativeRoot.split('/')) {
      const names = await readdir(path.join(rootPath, ...stored)).catch(() => []);
      const name = names.find((candidate) => candidate.toLowerCase() === part.toLowerCase());
      if (name === undefined) return;
      stored.push(name);
    }
    yield* this.delegate.scan(rootPath, relativePath(stored.join('/')), options);
  }
}

class SnapshotPausingScanner implements PathScanner {
  readonly fullScanStarted = deferred<void>();
  readonly subtreeScanCompleted = deferred<void>();
  readonly resumeFullScan = deferred<void>();
  private readonly delegate = new NodePathScanner();

  async *scan(
    rootPath: string,
    relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    if (relativeRoot !== '') {
      yield* this.delegate.scan(rootPath, relativeRoot, options);
      this.subtreeScanCompleted.resolve();
      return;
    }

    const snapshot: PathIndexEntry[] = [];
    for await (const entry of this.delegate.scan(rootPath, relativeRoot, options)) {
      snapshot.push(entry);
    }
    this.fullScanStarted.resolve();
    await this.resumeFullScan.promise;
    for (const entry of snapshot) yield entry;
  }
}

class BlockingFullScanner implements PathScanner {
  readonly started = deferred<void>();
  readonly resume = deferred<void>();
  fullScans = 0;

  async *scan(): AsyncIterable<PathIndexEntry> {
    this.fullScans += 1;
    this.started.resolve();
    await this.resume.promise;
    yield* [];
  }
}

class SecondScanPausingScanner implements PathScanner {
  readonly secondStarted = deferred<void>();
  readonly resumeSecond = deferred<void>();
  fullScans = 0;
  private readonly delegate = new NodePathScanner();

  async *scan(
    rootPath: string,
    relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    if (relativeRoot === '') {
      this.fullScans += 1;
      if (this.fullScans === 2) {
        this.secondStarted.resolve();
        await this.resumeSecond.promise;
      }
    }
    yield* this.delegate.scan(rootPath, relativeRoot, options);
  }
}

class FirstScanPausingScanner implements PathScanner {
  readonly firstStarted = deferred<void>();
  readonly resumeFirst = deferred<void>();
  fullScans = 0;

  async *scan(): AsyncIterable<PathIndexEntry> {
    this.fullScans += 1;
    if (this.fullScans === 1) {
      this.firstStarted.resolve();
      await this.resumeFirst.promise;
    }
    yield* [];
  }
}

class FailOnceScanner implements PathScanner {
  fullScans = 0;

  constructor(private readonly failure: unknown) {}

  async *scan(): AsyncIterable<PathIndexEntry> {
    this.fullScans += 1;
    if (this.fullScans === 1) throw this.failure;
    yield* [];
  }
}

class DisposalBlockingScanner implements PathScanner {
  readonly started = deferred<void>();

  async *scan(
    _rootPath: string,
    _relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    this.started.resolve();
    await new Promise<void>((_resolve, reject) => {
      const cancel = (): void => reject(options.signal.reason);
      if (options.signal.aborted) cancel();
      else options.signal.addEventListener('abort', cancel, { once: true });
    });
    yield* [];
  }
}

class RecoveryPausingScanner implements PathScanner {
  readonly recoveryStarted = deferred<void>();
  private readonly delegate = new NodePathScanner();
  private fullScans = 0;

  async *scan(
    rootPath: string,
    relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    if (relativeRoot === '') {
      this.fullScans += 1;
      if (this.fullScans > 1) {
        this.recoveryStarted.resolve();
        await new Promise<void>((resolve) => {
          if (options.signal.aborted) resolve();
          else options.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return;
      }
    }
    yield* this.delegate.scan(rootPath, relativeRoot, options);
  }
}

class RecordingScanner implements PathScanner {
  readonly scans: PortableRelativePath[] = [];
  private readonly delegate = new NodePathScanner();

  async *scan(
    rootPath: string,
    relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    this.scans.push(relativeRoot);
    yield* this.delegate.scan(rootPath, relativeRoot, options);
  }
}

class ControllableFullScanner extends RecordingScanner {
  private failNext = false;

  constructor(private readonly failure: unknown) {
    super();
  }

  failNextFullScan(): void {
    this.failNext = true;
  }

  override async *scan(
    rootPath: string,
    relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    if (relativeRoot === '' && this.failNext) {
      this.failNext = false;
      this.scans.push(relativeRoot);
      throw this.failure;
    }
    yield* super.scan(rootPath, relativeRoot, options);
  }
}

class RecordingPatchStore implements PathIndexStore {
  readonly appliedPatches: PathIndexPatch[][] = [];

  constructor(private readonly delegate: PathIndexStore) {}

  beginBuild(rootId: number): PathIndexBuild {
    return this.delegate.beginBuild(rootId);
  }

  applyPublishedPatches(rootId: number, patches: readonly PathIndexPatch[]): void {
    this.appliedPatches.push([...patches]);
    this.delegate.applyPublishedPatches(rootId, patches);
  }

  searchPaths(...args: Parameters<PathIndexStore['searchPaths']>) {
    return this.delegate.searchPaths(...args);
  }
}

class PublishCountingStore extends RecordingPatchStore {
  count = 0;

  override beginBuild(rootId: number): PathIndexBuild {
    const build = super.beginBuild(rootId);
    return {
      ...build,
      publish: (patches) => {
        build.publish(patches);
        this.count += 1;
      },
    };
  }
}

class PatchFailingStore implements PathIndexStore {
  constructor(
    private readonly delegate: PathIndexStore,
    private readonly failure: unknown
  ) {}

  beginBuild(rootId: number): PathIndexBuild {
    return this.delegate.beginBuild(rootId);
  }

  applyPublishedPatches(_rootId: number, _patches: readonly PathIndexPatch[]): void {
    throw this.failure;
  }

  searchPaths(...args: Parameters<PathIndexStore['searchPaths']>) {
    return this.delegate.searchPaths(...args);
  }
}

type FakeReadyOutcome = Result<void, unknown> | Promise<Result<void, unknown>> | 'pending';

class FakeWatchService implements IWatchService {
  private onEvents: ((events: WatchEvent[]) => void) | undefined;
  private onResync: (() => void) | undefined;
  private readonly readyOutcomes: FakeReadyOutcome[];
  watchCount = 0;
  releaseCount = 0;

  /** Each attachment consumes the next outcome; the final outcome repeats. */
  constructor(...readyOutcomes: FakeReadyOutcome[]) {
    this.readyOutcomes = readyOutcomes.length > 0 ? readyOutcomes : [ok(undefined)];
  }

  watch(
    _root: string,
    onEvents: (events: WatchEvent[]) => void,
    options: WatchOptions = {}
  ): WatchHandle {
    const outcome =
      this.readyOutcomes[Math.min(this.watchCount, this.readyOutcomes.length - 1)] ?? ok(undefined);
    this.watchCount += 1;
    this.onEvents = onEvents;
    this.onResync = options.onResync;
    return {
      ready: () =>
        outcome === 'pending' ? new Promise<never>(() => {}) : Promise.resolve(outcome),
      release: async () => {
        this.releaseCount += 1;
      },
    };
  }

  emit(events: WatchEvent[]): void {
    this.onEvents?.(events);
  }

  resync(): void {
    this.onResync?.();
  }

  async dispose(): Promise<void> {}
}

function createStore(): SqliteFileSearchStore {
  const handle = fileSearchStore.open(':memory:');
  const store = new SqliteFileSearchStore(handle);
  cleanups.push(() => handle.close());
  return store;
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'emdash-root-index-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return realpath(root);
}

async function writeFiles(rootPath: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    await mkdir(path.dirname(path.join(rootPath, file)), { recursive: true });
    await writeFile(path.join(rootPath, file), file);
  }
}

/** The hits a root holding exactly `files` should answer with, in code-unit order. */
function treeOf(files: readonly string[]): PathSearchHit[] {
  const kinds = new Map<string, PathSearchHit['kind']>();
  for (const file of files) {
    const parts = file.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      kinds.set(parts.slice(0, depth).join('/'), 'directory');
    }
    kinds.set(file, 'file');
  }
  return [...kinds.keys()]
    .sort()
    .map((hitPath) => ({ path: relativePath(hitPath), kind: kinds.get(hitPath) ?? 'file' }));
}

function sortedHits(store: SqliteFileSearchStore): PathSearchHit[] {
  return hits(store).sort((left, right) => (left.path < right.path ? -1 : 1));
}

/** A ready index over `rootPath` whose watcher attached before the first scan. */
async function startIndex<S extends PathScanner>(
  rootPath: string,
  scanner: S,
  store: PathIndexStore = createStore(),
  catalog: SqliteFileSearchStore = store as SqliteFileSearchStore
) {
  const root = catalog.upsertRoot({ rootKey: 'root-key', rootPath }).root;
  const watcher = new FakeWatchService();
  const scope = createScope({ label: 'root-index-letter-case-test' });
  cleanups.push(() => scope.dispose());
  const index = new RootIndex({
    root,
    store,
    watcher,
    scanner,
    exclusions: new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE, { caseSensitive: true }),
    scope,
    runScan: async (_signal, operation) => operation(),
    runWatchStart: async (_signal, operation) => operation(),
  });
  await reaches(index.watcherHealthChanges, scope, (health) => health === 'live');
  await index.reconcile();
  return { store: catalog, watcher, scanner, index };
}

function searchInput(rootPath: string, query: string): PathSearchInput {
  return { root: hostAbsolutePathFromNative(rootPath), query, kinds: ['file'] };
}

function hits(store: SqliteFileSearchStore): PathSearchHit[] {
  const result = store.searchPaths('root-key', '', ['file', 'directory'], 20);
  return result.kind === 'ready' ? result.hits : [];
}

/** Settles exactly when the cell publishes a matching value; no polling. */
function reaches<T>(
  source: Readable<T>,
  scope: Scope,
  predicate: (value: T) => boolean
): Promise<void> {
  return new Promise((resolve) => {
    observe(
      source,
      (current) => {
        if (predicate(current.value)) resolve();
      },
      { scope, immediate: true }
    );
  });
}

/** Like `eventually`, but also moves the injected clock so cooldowns and polls can fire. */
async function eventuallyAdvancing(
  clock: ManualClock,
  assertion: () => void,
  stepMs = 1_000
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await clock.advanceBy(stepMs);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
  throw lastError;
}

async function eventually(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
  throw lastError;
}
