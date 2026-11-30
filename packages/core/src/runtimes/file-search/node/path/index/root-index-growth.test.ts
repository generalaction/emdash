import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { afterEach, describe, expect, it } from 'vitest';
import type { PortableRelativePath } from '#primitives/path/api';
import type { IWatchService } from '#services/fs-watch/api';
import { DefaultFileSearchExclusions } from '../../exclusions';
import { GenerationReclaimer } from '../../storage/generation-reclaimer';
import { SqliteFileSearchStore } from '../../storage/sqlite-file-search-store';
import { fileSearchStore } from '../../storage/store';
import type { PathIndexEntry } from './path-index-store';
import { RootIndex } from './root-index';
import type { PathScanOptions, PathScanner } from './scanner';

const ENTRIES = 5_000;
const CYCLES = 5;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Regression test for #3451: every rebuild of an unchanged tree left its deleted generation
// behind as FTS5 delete markers and a WAL the size of the delete, so the file grew per rebuild.
describe('RootIndex rebuild growth', () => {
  it('keeps database pages and WAL size bounded across rebuilds of an unchanged tree', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'emdash-root-index-growth-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, 'file-search.db');
    const { handle, store, reclaimer, scope } = openStore(databasePath);
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: directory }).root;
    const index = new RootIndex({
      root,
      store,
      watcher: new AttachedWatchService(),
      scanner: new FixedTreeScanner(),
      exclusions: new DefaultFileSearchExclusions({ caseSensitive: true }),
      scope,
      runScan: async (_signal, operation) => operation(),
      runWatchStart: async (_signal, operation) => operation(),
    });
    const pages = () => handle.connection.native.pragma('page_count', { simple: true }) as number;
    const walBytes = async () =>
      (await stat(`${databasePath}-wal`).catch(() => ({ size: 0 }))).size;

    await index.reconcile();
    await reclaimer.idle();
    const firstPages = pages();
    const firstWal = await walBytes();
    for (let cycle = 2; cycle <= CYCLES; cycle += 1) {
      await index.reconcile();
      await reclaimer.idle();
      expect({ cycle, pages: pages() <= firstPages * 1.25 }).toEqual({ cycle, pages: true });
      expect({ cycle, wal: (await walBytes()) <= firstWal * 1.25 }).toEqual({ cycle, wal: true });
    }
  }, 120_000);

  it('reclaims builds cancelled part-way without a later successful build', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'emdash-root-index-cancel-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const { handle, store, reclaimer, scope } = openStore(path.join(directory, 'file-search.db'));
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: directory }).root;
    const pages = () => handle.connection.native.pragma('page_count', { simple: true }) as number;
    const rows = () =>
      (
        handle.connection.native.prepare('SELECT count(*) AS n FROM path_entries').get() as {
          n: number;
        }
      ).n;
    const build = (scanner: PathScanner, buildScope = scope.child('build')) =>
      new RootIndex({
        root,
        store,
        watcher: new AttachedWatchService(),
        scanner,
        exclusions: new DefaultFileSearchExclusions({ caseSensitive: true }),
        scope: buildScope,
        runScan: async (_signal, operation) => operation(),
        runWatchStart: async (_signal, operation) => operation(),
      });

    await build(new FixedTreeScanner()).reconcile();
    await reclaimer.idle();
    const firstPages = pages();
    for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
      // A project opened and closed before its scan finished: the activation's scope is disposed.
      const buildScope = scope.child(`cancelled-${cycle}`);
      const scanner = new HalfwayScanner();
      const reconcile = build(scanner, buildScope)
        .reconcile()
        .catch(() => {});
      await scanner.halfway;
      await buildScope.dispose();
      await reconcile;
      await reclaimer.idle();
      expect({ cycle, pages: pages() <= firstPages * 1.25 }).toEqual({ cycle, pages: true });
      expect(rows()).toBe(ENTRIES);
    }
  }, 120_000);

  it('reclaims a build that a crash left behind when the store opens', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'emdash-root-index-crash-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const databasePath = path.join(directory, 'file-search.db');
    const crashed = fileSearchStore.open(databasePath);
    const store = new SqliteFileSearchStore(crashed);
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: directory }).root;
    const entries = Array.from({ length: 4_000 }, (_, index) => ({
      path: `src/file-${index}.ts` as PortableRelativePath,
      kind: 'file' as const,
    }));
    const published = store.beginBuild(root.id);
    for (let start = 0; start < entries.length; start += 500) {
      published.append(entries.slice(start, start + 500));
    }
    published.publish([]);
    const abandoned = store.beginBuild(root.id);
    abandoned.append(entries.slice(0, 500));
    crashed.close();

    const { handle, reclaimer } = openStore(databasePath);
    await reclaimer.idle();
    expect(
      handle.connection.native
        .prepare('SELECT generation, count(*) AS n FROM path_entries GROUP BY generation')
        .all()
    ).toEqual([{ generation: 1, n: 4_000 }]);
  });
});

function openStore(databasePath: string) {
  const handle = fileSearchStore.open(databasePath);
  const scope = createScope({ label: 'root-index-growth-test' });
  cleanups.push(() => handle.close());
  cleanups.push(() => scope.dispose());
  const holder: { reclaimer?: GenerationReclaimer } = {};
  const store = new SqliteFileSearchStore(handle, () => holder.reclaimer?.request());
  const reclaimer = new GenerationReclaimer(store, scope, (_context, error) => {
    throw error;
  });
  holder.reclaimer = reclaimer;
  reclaimer.request();
  return { handle, store, reclaimer, scope };
}

/** Yields half of the fixed tree, then waits until its scan is cancelled. */
class HalfwayScanner implements PathScanner {
  private reached: () => void = () => {};
  readonly halfway = new Promise<void>((resolve) => (this.reached = resolve));

  async *scan(
    rootPath: string,
    relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    let index = 0;
    for await (const entry of new FixedTreeScanner().scan()) {
      if (index++ === ENTRIES / 2) {
        this.reached();
        await new Promise<void>((_resolve, reject) => {
          if (options.signal.aborted) reject(options.signal.reason);
          options.signal.addEventListener('abort', () => reject(options.signal.reason));
        });
      }
      yield entry;
    }
  }
}

class FixedTreeScanner implements PathScanner {
  async *scan(): AsyncIterable<PathIndexEntry> {
    for (let index = 0; index < ENTRIES; index += 1) {
      const directory = `packages/package-${index % 40}/src/feature-${index % 13}`;
      yield {
        path: `${directory}/component-${index}-service-handler.ts` as PortableRelativePath,
        kind: 'file',
      };
    }
  }
}

class AttachedWatchService implements IWatchService {
  watch() {
    return { ready: async () => ok(undefined), release: async () => {} };
  }

  async dispose(): Promise<void> {}
}
