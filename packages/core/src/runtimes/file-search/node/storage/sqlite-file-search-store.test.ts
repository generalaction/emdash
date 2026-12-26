import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { PortableRelativePath } from '#primitives/path/api';
import type { StoreHandle } from '#primitives/sqlite-store/api';
import type { PathIndexPatch } from '../path/index/path-index-store';
import { relativePath as relative } from '../testing/paths';
import { SqliteFileSearchStore } from './sqlite-file-search-store';
import { fileSearchStore, type FileSearchDb } from './store';

const handles: Array<StoreHandle<FileSearchDb, Database.Database>> = [];
const directories: string[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('SqliteFileSearchStore', () => {
  it('persists canonical roots idempotently and rejects conflicting identity rows', () => {
    const store = createStore();
    const created = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' });

    expect(created.kind).toBe('created');
    expect(store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).kind).toBe(
      'unchanged'
    );
    publish(store, created.root.id, [{ path: relative('src/index.ts'), kind: 'file' }]);
    expect(store.searchPaths('root-key', '', ['file'], 20)).toMatchObject({ kind: 'ready' });

    expect(() =>
      store.upsertRoot({ rootKey: 'root-key', rootPath: '/canonical-workspace' })
    ).toThrow('Corrupt file-search root identity');
    expect(store.listRoots()).toEqual([
      { id: created.root.id, rootKey: 'root-key', rootPath: '/workspace' },
    ]);

    store.deleteRoot('root-key');
    store.deleteRoot('root-key');
    expect(store.listRoots()).toEqual([]);
  });

  it('keeps the published generation visible until a complete replacement is published', () => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, [{ path: relative('old.ts'), kind: 'file' }]);

    const replacement = store.beginBuild(root.id);
    replacement.append([{ path: relative('new.ts'), kind: 'file' }]);
    expect(store.searchPaths('root-key', '', ['file'], 20)).toEqual({
      kind: 'ready',
      hits: [{ path: 'old.ts', kind: 'file' }],
    });

    replacement.publish([]);
    expect(store.searchPaths('root-key', '', ['file'], 20)).toEqual({
      kind: 'ready',
      hits: [{ path: 'new.ts', kind: 'file' }],
    });

    const discarded = store.beginBuild(root.id);
    discarded.append([{ path: relative('discarded.ts'), kind: 'file' }]);
    discarded.discard();
    discarded.discard();
    expect(store.searchPaths('root-key', '', ['file'], 20)).toEqual({
      kind: 'ready',
      hits: [{ path: 'new.ts', kind: 'file' }],
    });
  });

  it('reclaims a superseded generation in bounded batches and leaves none of its rows', () => {
    const { store, handle } = createStoreWithHandle();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    const entries = (prefix: string) =>
      Array.from({ length: 12_000 }, (_, index) => ({
        path: relative(`${prefix}/file-${index}.ts`),
        kind: 'file' as const,
      }));
    publish(store, root.id, entries('old'));
    publish(store, root.id, entries('new'));
    const unpublished = store.beginBuild(root.id);
    unpublished.append([{ path: relative('building.ts'), kind: 'file' }]);

    let steps = 0;
    while (store.reclaimStep(root.id)) steps += 1;

    const generations = handle.connection.native
      .prepare('SELECT generation, count(*) AS count FROM path_entries GROUP BY generation')
      .all();
    expect(generations).toEqual([
      { generation: 2, count: 12_000 },
      { generation: 3, count: 1 },
    ]);
    // 12,000 rows at 5,000 per transaction, then at least one FTS merge step.
    expect(steps).toBeGreaterThanOrEqual(4);
    expect(store.searchPaths('root-key', 'file-11999', ['file'], 5)).toEqual({
      kind: 'ready',
      hits: [{ path: 'new/file-11999.ts', kind: 'file' }],
    });

    unpublished.discard();
    while (store.reclaimStep(root.id));
    expect(
      handle.connection.native.prepare('SELECT count(*) AS count FROM path_entries').get()
    ).toEqual({ count: 12_000 });
  });

  it('keeps pages bounded when another root writes between FTS merge steps', () => {
    const { store, handle } = createFileStore();
    const busy = store.upsertRoot({ rootKey: 'busy', rootPath: '/busy' }).root;
    const other = store.upsertRoot({ rootKey: 'other', rootPath: '/other' }).root;
    // Enough rows that the FTS index has more than 500 data blocks, so merges take several steps.
    const entries = Array.from({ length: 25_000 }, (_, index) => ({
      path: relative(`packages/package-${index % 40}/src/component-${index}-service-handler.ts`),
      kind: 'file' as const,
    }));
    publish(store, other.id, entries.slice(0, 1_000));
    const pages = () => handle.connection.native.pragma('page_count', { simple: true }) as number;

    let firstPages = 0;
    let churn = 0;
    for (let cycle = 1; cycle <= 4; cycle += 1) {
      publish(store, busy.id, entries);
      let steps = 0;
      while (store.reclaimStep(busy.id)) {
        steps += 1;
        churn += 1;
        store.applyPublishedPatches(other.id, [
          { kind: 'upsert', entry: { path: relative(`churn/file-${churn}.ts`), kind: 'file' } },
        ]);
        expect(steps).toBeLessThan(1_000);
      }
      if (cycle === 1) firstPages = pages();
      expect({ cycle, ratio: pages() / firstPages <= 1.25 }).toEqual({ cycle, ratio: true });
    }
  }, 120_000);

  it('limits the WAL and leaves an existing auto_vacuum = 0 database in that mode', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'emdash-file-search-store-'));
    directories.push(directory);
    const databasePath = path.join(directory, 'file-search.db');
    // A table created before the store opens the file fixes auto_vacuum at NONE, as in old files.
    const legacy = new Database(databasePath);
    legacy.exec('CREATE TABLE legacy_marker(x)');
    legacy.close();
    const handle = fileSearchStore.open(databasePath);
    handles.push(handle);
    const native = handle.connection.native;
    expect(native.pragma('journal_size_limit', { simple: true })).toBe(67_108_864);
    expect(native.pragma('auto_vacuum', { simple: true })).toBe(0);

    const store = new SqliteFileSearchStore(handle);
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    const entries = Array.from({ length: 6_000 }, (_, index) => ({
      path: relative(`src/file-${index}.ts`),
      kind: 'file' as const,
    }));
    publish(store, root.id, entries);
    publish(store, root.id, entries);
    let steps = 0;
    while (store.reclaimStep(root.id)) expect((steps += 1)).toBeLessThan(1_000);
    expect(native.prepare('SELECT count(*) AS rows FROM path_entries').get()).toEqual({
      rows: 6_000,
    });
  });

  // Synchronous SQLite work: its time limit can only fire after it returns, so it flags slowness,
  // never a hang. Loaded runners stall disk I/O for seconds; the work itself takes about 1 s.
  it('finishes an FTS merge that a restart interrupted', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'emdash-file-search-store-'));
    directories.push(directory);
    const databasePath = path.join(directory, 'file-search.db');
    // Enough to leave unmerged FTS segments (without the merge after reopening, pages / compact
    // is about 1.75; with it about 1.01), and small enough to stay far from the time limit.
    const entries = Array.from({ length: 2_000 }, (_, index) => ({
      path: relative(`src/feature-${index % 30}/file-${index}-handler.ts`),
      kind: 'file' as const,
    }));
    const compact = (() => {
      const { store, handle } = createFileStore();
      const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
      publish(store, root.id, entries);
      while (store.reclaimStep(root.id));
      return handle.connection.native.pragma('page_count', { simple: true }) as number;
    })();

    const first = fileSearchStore.open(databasePath);
    const store = new SqliteFileSearchStore(first);
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, entries);
    publish(store, root.id, entries);
    const oldRows = first.connection.native.prepare(
      'SELECT count(*) AS rows FROM path_entries WHERE generation = 1'
    );
    // Stop right after the last delete batch, before any merge step runs.
    while ((oldRows.get() as { rows: number }).rows > 0) store.reclaimStep(root.id);
    first.close();

    const reopened = fileSearchStore.open(databasePath);
    handles.push(reopened);
    const next = new SqliteFileSearchStore(reopened);
    while (next.reclaimStep(root.id));
    const pages = reopened.connection.native.pragma('page_count', { simple: true }) as number;
    expect(pages / compact).toBeLessThanOrEqual(1.25);
  }, 30_000);

  it('applies file and subtree patches atomically to the published generation', () => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, [
      { path: relative('src'), kind: 'directory' },
      { path: relative('src/old.ts'), kind: 'file' },
      { path: relative('keep.ts'), kind: 'file' },
    ]);

    store.applyPublishedPatches(root.id, [
      {
        kind: 'replace-subtree',
        path: relative('src'),
        entries: [
          { path: relative('src'), kind: 'directory' },
          { path: relative('src/new.ts'), kind: 'file' },
        ],
      },
      { kind: 'upsert', entry: { path: relative('added.ts'), kind: 'file' } },
      { kind: 'delete-subtree', path: relative('keep.ts') },
    ]);

    expect(store.searchPaths('root-key', '', ['file', 'directory'], 20)).toEqual({
      kind: 'ready',
      hits: [
        { path: 'added.ts', kind: 'file' },
        { path: 'src', kind: 'directory' },
        { path: 'src/new.ts', kind: 'file' },
      ],
    });
  });

  it('uses path ordering for empty text, substring fallback for short text, and FTS for terms', () => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, [
      { path: relative('packages/core/src/ButtonManager.ts'), kind: 'file' },
      { path: relative('packages/core/src/manager.ts'), kind: 'file' },
      { path: relative('packages/chat-ui/src/button.tsx'), kind: 'file' },
      { path: relative('packages/core/src/components'), kind: 'directory' },
    ]);

    expect(store.searchPaths('root-key', '', ['directory'], 20)).toEqual({
      kind: 'ready',
      hits: [{ path: 'packages/core/src/components', kind: 'directory' }],
    });
    expect(store.searchPaths('root-key', 'BU', ['file'], 20)).toEqual({
      kind: 'ready',
      hits: [
        { path: 'packages/chat-ui/src/button.tsx', kind: 'file' },
        { path: 'packages/core/src/ButtonManager.ts', kind: 'file' },
      ],
    });
    expect(store.searchPaths('root-key', 'core button', ['file'], 20)).toEqual({
      kind: 'ready',
      hits: [{ path: 'packages/core/src/ButtonManager.ts', kind: 'file' }],
    });
    expect(store.searchPaths('root-key', 'core bu', ['file'], 20)).toEqual({
      kind: 'ready',
      hits: [{ path: 'packages/core/src/ButtonManager.ts', kind: 'file' }],
    });

    expect(() => store.searchPaths('root-key', 'core"button', ['file'], 20)).not.toThrow();
    expect(() => store.searchPaths('root-key', 'NEAR(core)', ['file'], 20)).not.toThrow();
    expect(() => store.searchPaths('root-key', 'core*', ['file'], 20)).not.toThrow();
  });

  it('escapes wildcard characters when deleting a subtree', () => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, [
      { path: relative('wild%'), kind: 'directory' },
      { path: relative('wild%/deleted.ts'), kind: 'file' },
      { path: relative('wild-card'), kind: 'directory' },
      { path: relative('wild-card/kept.ts'), kind: 'file' },
    ]);

    store.applyPublishedPatches(root.id, [{ kind: 'delete-subtree', path: relative('wild%') }]);
    expect(store.searchPaths('root-key', '', ['file', 'directory'], 20)).toEqual({
      kind: 'ready',
      hits: [
        { path: 'wild-card', kind: 'directory' },
        { path: 'wild-card/kept.ts', kind: 'file' },
      ],
    });
  });

  it('deleting a subtree keeps a sibling differing by case', () => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, [
      { path: relative('foo/a.ts'), kind: 'file' },
      { path: relative('Foo/b.ts'), kind: 'file' },
    ]);

    store.applyPublishedPatches(root.id, [{ kind: 'delete-subtree', path: relative('foo') }]);

    expect(store.searchPaths('root-key', '', ['file'], 20)).toEqual({
      kind: 'ready',
      hits: [{ path: 'Foo/b.ts', kind: 'file' }],
    });
  });

  it('deletes the other letter-case spellings of a path and their subtrees', () => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, [
      { path: relative('src'), kind: 'directory' },
      { path: relative('src/Foo'), kind: 'directory' },
      { path: relative('src/Foo/Bar/a.ts'), kind: 'file' },
      { path: relative('src/FOO'), kind: 'directory' },
      { path: relative('src/fOO/b.ts'), kind: 'file' },
      { path: relative('src/foo'), kind: 'directory' },
      { path: relative('src/foo/Bar/a.ts'), kind: 'file' },
      { path: relative('src/Foo.ts'), kind: 'file' },
      { path: relative('src/Foobar/c.ts'), kind: 'file' },
      { path: relative('src/Fo'), kind: 'file' },
      { path: relative('Src/Foo/d.ts'), kind: 'file' },
      { path: relative('lib/Foo/e.ts'), kind: 'file' },
    ]);

    store.applyPublishedPatches(root.id, [
      { kind: 'delete-case-variants', path: relative('src/foo') },
    ]);

    expect(paths(store)).toEqual([
      'Src/Foo/d.ts',
      'lib/Foo/e.ts',
      'src',
      'src/Fo',
      'src/Foo.ts',
      'src/Foobar/c.ts',
      'src/foo',
      'src/foo/Bar/a.ts',
    ]);
  });

  it.each([
    ['old name then new name', ['delete-old', 'new']],
    ['new name then old name', ['new', 'delete-old']],
    ['new name only', ['new']],
  ] as const)('leaves one spelling after a letter-case rename reported as %s', (_title, order) => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, [
      { path: relative('Foo'), kind: 'directory' },
      { path: relative('Foo/a.ts'), kind: 'file' },
      { path: relative('Notes.md'), kind: 'file' },
    ]);
    const renamed: Record<(typeof order)[number], PathIndexPatch[]> = {
      'delete-old': [
        { kind: 'delete-subtree', path: relative('Foo') },
        { kind: 'delete-subtree', path: relative('Notes.md') },
      ],
      new: [
        { kind: 'delete-case-variants', path: relative('foo') },
        {
          kind: 'replace-subtree',
          path: relative('foo'),
          entries: [
            { path: relative('foo'), kind: 'directory' },
            { path: relative('foo/a.ts'), kind: 'file' },
          ],
        },
        { kind: 'delete-case-variants', path: relative('notes.md') },
        { kind: 'upsert', entry: { path: relative('notes.md'), kind: 'file' } },
      ],
    };

    store.applyPublishedPatches(
      root.id,
      order.flatMap((part) => renamed[part])
    );

    expect(paths(store)).toEqual(['foo', 'foo/a.ts', 'notes.md']);
    expect(paths(store, 'foo')).toEqual(['foo', 'foo/a.ts']);
  });

  it('deletes letter-case spellings from the generation a build publishes', () => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    const build = store.beginBuild(root.id);
    build.append([
      { path: relative('Foo'), kind: 'directory' },
      { path: relative('Foo/a.ts'), kind: 'file' },
    ]);

    build.publish([
      { kind: 'delete-case-variants', path: relative('foo') },
      { kind: 'upsert', entry: { path: relative('foo'), kind: 'directory' } },
    ]);

    expect(paths(store)).toEqual(['foo']);
  });

  it('deletes spellings that use another form of a letter with more than two', () => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, [
      { path: relative('ΟΔΟΣ.ts'), kind: 'file' },
      { path: relative('οδοσ.ts'), kind: 'file' },
      { path: relative('κοσμος.ts'), kind: 'file' },
      { path: relative('ISI.ts'), kind: 'file' },
      { path: relative('isi.ts'), kind: 'file' },
    ]);

    store.applyPublishedPatches(root.id, [
      { kind: 'delete-case-variants', path: relative('οδος.ts') },
      { kind: 'delete-case-variants', path: relative('ΚΟΣΜΟΣ.ts') },
      // The dotless letter is not the dotted one, so neither of the two rows above is a spelling.
      { kind: 'delete-case-variants', path: relative('ısı.ts') },
    ]);

    expect(paths(store)).toEqual(['ISI.ts', 'isi.ts']);
  });

  it('keeps every row when no other spelling of the path is indexed', () => {
    const store = createStore();
    const root = store.upsertRoot({ rootKey: 'root-key', rootPath: '/workspace' }).root;
    publish(store, root.id, [
      { path: relative('2024'), kind: 'directory' },
      { path: relative('2024/a.ts'), kind: 'file' },
      { path: relative('Ünïcode.ts'), kind: 'file' },
      { path: relative('ünïcode.ts'), kind: 'file' },
    ]);

    store.applyPublishedPatches(root.id, [
      { kind: 'delete-case-variants', path: relative('2024') },
      { kind: 'delete-case-variants', path: relative('missing.ts') },
    ]);
    expect(paths(store)).toEqual(['2024', '2024/a.ts', 'Ünïcode.ts', 'ünïcode.ts']);

    store.applyPublishedPatches(root.id, [
      { kind: 'delete-case-variants', path: relative('ünïcode.ts') },
    ]);
    expect(paths(store)).toEqual(['2024', '2024/a.ts', 'ünïcode.ts']);
  });
});

function createStore(): SqliteFileSearchStore {
  return createStoreWithHandle().store;
}

/** Indexed paths matching `query`, in code-unit order. */
function paths(store: SqliteFileSearchStore, query = ''): string[] {
  const result = store.searchPaths('root-key', query, ['file', 'directory'], 50);
  return result.kind === 'ready' ? result.hits.map((hit) => hit.path).sort() : [];
}

function createFileStore() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'emdash-file-search-store-'));
  directories.push(directory);
  const handle = fileSearchStore.open(path.join(directory, 'file-search.db'));
  handles.push(handle);
  return { store: new SqliteFileSearchStore(handle), handle };
}

function createStoreWithHandle() {
  const handle = fileSearchStore.open(':memory:');
  handles.push(handle);
  return { store: new SqliteFileSearchStore(handle), handle };
}

function publish(
  store: SqliteFileSearchStore,
  rootId: number,
  entries: Array<{ path: PortableRelativePath; kind: 'file' | 'directory' }>
): void {
  const build = store.beginBuild(rootId);
  for (let start = 0; start < entries.length; start += 500) {
    build.append(entries.slice(start, start + 500));
  }
  build.publish([]);
}
