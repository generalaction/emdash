import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { afterEach, describe, expect, it } from 'vitest';
import type { PortableRelativePath } from '#primitives/path/api';
import type { IWatchService } from '#services/fs-watch/api';
import { DefaultFileSearchExclusions } from '../../exclusions';
import { SqliteFileSearchStore } from '../../storage/sqlite-file-search-store';
import { fileSearchStore } from '../../storage/store';
import type { PathIndexEntry } from './path-index-store';
import { RootIndex } from './root-index';
import type { PathScanner } from './scanner';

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
    const handle = fileSearchStore.open(databasePath);
    cleanups.push(() => handle.close());
    const store = new SqliteFileSearchStore(handle);
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: directory }).root;
    const scope = createScope({ label: 'root-index-growth-test' });
    cleanups.push(() => scope.dispose());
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
    const firstPages = pages();
    const firstWal = await walBytes();
    for (let cycle = 2; cycle <= CYCLES; cycle += 1) {
      await index.reconcile();
      expect({ cycle, pages: pages() <= firstPages * 1.25 }).toEqual({ cycle, pages: true });
      expect({ cycle, wal: (await walBytes()) <= firstWal * 1.25 }).toEqual({ cycle, wal: true });
    }
  }, 120_000);
});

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
