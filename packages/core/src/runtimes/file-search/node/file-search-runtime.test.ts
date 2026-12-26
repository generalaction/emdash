import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deferred } from '@emdash/shared/testing';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoreHandle } from '#primitives/sqlite-store/api';
import type { IWatchService } from '#services/fs-watch/api';
import { FileSearchRuntime } from './file-search-runtime';
import { hostAbsolutePathFromNative } from './native-paths';
import { fileSearchStore, type FileSearchDb } from './storage/store';
import { NoopWatchService } from './testing/watch';

const hasRipgrep = spawnSync('rg', ['--version'], { stdio: 'ignore' }).status === 0;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('FileSearchRuntime', () => {
  it('composes root lifecycle and path search behind a flat runtime API', async () => {
    const rootPath = await createRoot();
    await mkdir(path.join(rootPath, 'src'));
    await writeFile(path.join(rootPath, 'src', 'index.ts'), 'export {}');
    const runtime = createRuntime();
    const root = hostAbsolutePathFromNative(rootPath);

    await expect(
      runtime.searchPaths({ root, query: '', kinds: ['file', 'directory'] })
    ).resolves.toMatchObject({ success: false, error: { type: 'root-not-registered' } });
    // Attaching to the activeRoot status state IS acquiring the lease.
    const lease = runtime.activeRoots.acquireState({ root }, 'status');
    await lease.ready();

    await vi.waitFor(async () => {
      expect(
        await runtime.searchPaths({ root, query: 'index', kinds: ['file'], limit: 20 })
      ).toEqual({
        success: true,
        data: { hits: [{ path: 'src/index.ts', kind: 'file' }] },
      });
    });

    await lease.release();
    await expect(runtime.evictRoot({ root })).resolves.toEqual({
      success: true,
      data: undefined,
    });
    await expect(runtime.evictRoot({ root })).resolves.toEqual({
      success: true,
      data: undefined,
    });
    // Eviction deletes the durable row, so no cold generation remains either.
    await expect(runtime.searchPaths({ root, query: '', kinds: ['file'] })).resolves.toMatchObject({
      success: false,
      error: { type: 'root-not-registered' },
    });
  });

  it('serves persisted generations cold in a new runtime without starting watchers', async () => {
    const parent = await createRoot();
    const rootPath = path.join(parent, 'workspace');
    const databasePath = path.join(parent, 'file-search.db');
    await mkdir(rootPath);
    await writeFile(path.join(rootPath, 'restored.ts'), 'export {}');
    const root = hostAbsolutePathFromNative(rootPath);

    const first = createRuntime(databasePath);
    const lease = first.activeRoots.acquireState({ root }, 'status');
    await lease.ready();
    await vi.waitFor(async () => {
      expect(await first.searchPaths({ root, query: '', kinds: ['file'] })).toMatchObject({
        success: true,
      });
    });
    await first.dispose();

    // Persisted rows are cold cache, not registrations: the new runtime serves
    // the published generation immediately and attaches zero watchers.
    const watcher = new CountingWatchService();
    const second = createRuntime(databasePath, watcher);
    await expect(second.searchPaths({ root, query: '', kinds: ['file'] })).resolves.toEqual({
      success: true,
      data: { hits: [{ path: 'restored.ts', kind: 'file' }] },
    });
    expect(watcher.watchCount).toBe(0);
  });

  it('applies a root-specific exclusion policy to path search', async () => {
    const rootPath = await createRoot();
    await mkdir(path.join(rootPath, 'generated'));
    await writeFile(path.join(rootPath, 'generated', 'hidden.ts'), 'VALUE\n');
    await writeFile(path.join(rootPath, 'keep.ts'), 'VALUE\n');
    const runtime = createRuntime();
    const root = hostAbsolutePathFromNative(rootPath);
    const lease = await acquireSearchableRoot(runtime, { root, exclusions: ['generated'] });

    await expect(runtime.searchPaths({ root, query: '.ts', kinds: ['file'] })).resolves.toEqual({
      success: true,
      data: { hits: [{ path: 'keep.ts', kind: 'file' }] },
    });

    await lease.release();
  });

  it.skipIf(!hasRipgrep)('uses default content exclusions without own patterns', async () => {
    const rootPath = await createRoot();
    await mkdir(path.join(rootPath, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(rootPath, 'node_modules', 'pkg', 'hidden.ts'), 'VALUE\n');
    await writeFile(path.join(rootPath, 'keep.ts'), 'VALUE\n');
    const runtime = createRuntime();
    const root = hostAbsolutePathFromNative(rootPath);
    const lease = await acquireSearchableRoot(runtime, { root });

    await expect(
      runtime.searchContent(
        { root, query: 'VALUE' },
        { signal: new AbortController().signal, onProgress: () => {} }
      )
    ).resolves.toEqual({
      success: true,
      data: {
        files: [
          {
            path: 'keep.ts',
            matches: [
              expect.objectContaining({
                lineNumber: 1,
                previewText: 'VALUE',
              }),
            ],
          },
        ],
        complete: true,
      },
    });

    await lease.release();
  });
});

class CountingWatchService extends NoopWatchService {
  watchCount = 0;

  override watch(): ReturnType<NoopWatchService['watch']> {
    this.watchCount += 1;
    return super.watch();
  }
}

function createRuntime(
  databasePath = ':memory:',
  watcher: IWatchService = new NoopWatchService()
): FileSearchRuntime {
  const handle: StoreHandle<FileSearchDb, Database.Database> = fileSearchStore.open(databasePath);
  const runtime = new FileSearchRuntime({ handle, watcher });
  cleanups.push(async () => {
    await runtime.dispose();
    handle.close();
  });
  return runtime;
}

async function createRoot(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'emdash-file-search-runtime-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return realpath(directory);
}

async function acquireSearchableRoot(
  runtime: FileSearchRuntime,
  key: Parameters<FileSearchRuntime['activeRoots']['acquireState']>[0]
) {
  const lease = runtime.activeRoots.acquireState(key, 'status');
  const source = await lease.ready();
  const isSearchable = async (): Promise<boolean> => {
    const snapshot = await source.snapshot();
    const data = snapshot.data as { phase: string; availability?: string };
    return data.phase === 'active' && data.availability === 'searchable';
  };
  if (await isSearchable()) return lease;

  const reached = deferred<void>();
  const unsubscribe = await source.subscribe(() => {
    void isSearchable().then((searchable) => {
      if (searchable) reached.resolve();
    }, reached.reject);
  });
  try {
    await reached.promise;
    return lease;
  } finally {
    await unsubscribe();
  }
}
