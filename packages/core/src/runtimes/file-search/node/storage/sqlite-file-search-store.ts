import type Database from 'better-sqlite3';
import { and, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';
import {
  parsePortableRelativePath,
  portableRelativePathBasename,
  type PortableRelativePath,
} from '#primitives/path/api';
import type { StoreHandle } from '#primitives/sqlite-store/api';
import type { PathEntryKind, PathSearchHit } from '#runtimes/file-search/api';
import { otherLetterCases } from '../path/index/letter-case';
import type {
  PathIndexBuild,
  PathIndexEntry,
  PathIndexPatch,
  PathIndexStore,
  PathIndexStoreSearchResult,
} from '../path/index/path-index-store';
import type { StoredFileSearchRoot } from '../root/registered-root';
import type { FileSearchRootUpsertResult, RootCatalogStore } from '../root/root-registry';
import { pathEntries, registeredRoots } from './schema';
import type { FileSearchDb } from './store';

type RootRow = typeof registeredRoots.$inferSelect;

/** Rows deleted per reclaim transaction; bounds the WAL a reclaim step can grow. */
const RECLAIM_DELETE_BATCH = 5_000;
/** Pages one FTS5 merge step may write; merging purges the delete markers row deletes leave. */
const RECLAIM_FTS_MERGE_PAGES = 500;
const RECLAIM_VACUUM_PAGES = 2_000;

type PathRow = {
  relativePath: string;
  kind: string;
};

/** Synchronous by design: this adapter runs inside the dedicated file-search worker. */
export class SqliteFileSearchStore implements RootCatalogStore, PathIndexStore {
  private readonly database: Database.Database;
  /** Generation each root is currently building; reclaim never touches it. */
  private readonly activeBuilds = new Map<number, number>();
  /**
   * FTS5 merge progress. `-N` starts a merge across all levels and `+N` continues it; starting
   * in 'start' also finishes a merge a previous session left behind.
   */
  private ftsMerge: 'start' | 'continue' | 'done' = 'start';
  private firstPathFrom: Database.Statement<[number, number, string], PathRow> | undefined;

  /** `onRetired` runs after a publish or discard leaves a generation for `reclaimStep`. */
  constructor(
    private readonly handle: StoreHandle<FileSearchDb, Database.Database>,
    private readonly onRetired: () => void = () => {}
  ) {
    this.database = handle.connection.native;
  }

  listRoots(): StoredFileSearchRoot[] {
    return this.handle.db
      .select()
      .from(registeredRoots)
      .orderBy(registeredRoots.id)
      .all()
      .map(toStoredRoot);
  }

  upsertRoot(input: { rootKey: string; rootPath: string }): FileSearchRootUpsertResult {
    const existing = this.rootByKey(input.rootKey);
    if (!existing) {
      const created = this.handle.db
        .insert(registeredRoots)
        .values({ rootKey: input.rootKey, rootPath: input.rootPath })
        .returning({ id: registeredRoots.id })
        .get();
      return { kind: 'created', root: { id: created.id, ...input } };
    }

    if (existing.rootPath === input.rootPath) {
      return { kind: 'unchanged', root: toStoredRoot(existing) };
    }
    throw new Error(`Corrupt file-search root identity: ${input.rootKey}`);
  }

  deleteRoot(rootKey: string): void {
    this.handle.db.delete(registeredRoots).where(eq(registeredRoots.rootKey, rootKey)).run();
  }

  beginBuild(rootId: number): PathIndexBuild {
    if (this.activeBuilds.has(rootId)) {
      throw new Error(`File-search root already has an active build: ${rootId}`);
    }
    const root = this.rootById(rootId);
    if (!root) throw new Error(`Cannot build an unknown file-search root: ${rootId}`);
    // Leftover rows of discarded builds may still await reclaim; never reuse their generation.
    const highest = this.database
      .prepare('SELECT max(generation) AS generation FROM path_entries WHERE root_id = ?')
      .get(rootId) as { generation: number | null };
    const generation = Math.max(root.currentGeneration ?? 0, highest.generation ?? 0) + 1;
    this.activeBuilds.set(rootId, generation);

    let state: 'open' | 'published' | 'discarded' = 'open';
    const assertBuildOpen = (): void => {
      if (state !== 'open') throw new Error(`Path-index build is already ${state}`);
    };

    return {
      append: (entries) => {
        assertBuildOpen();
        this.handle.transaction(() => this.insertEntries(rootId, generation, entries));
      },
      publish: (finalPatches) => {
        assertBuildOpen();
        this.handle.transaction(() => {
          this.applyPatches(rootId, generation, finalPatches);
          const updated = this.handle.db
            .update(registeredRoots)
            .set({ currentGeneration: generation })
            .where(eq(registeredRoots.id, rootId))
            .run();
          if (updated.changes !== 1) {
            throw new Error(`File-search root disappeared during build: ${rootId}`);
          }
        });
        state = 'published';
        this.activeBuilds.delete(rootId);
        this.onRetired();
      },
      discard: () => {
        if (state !== 'open') return;
        state = 'discarded';
        this.activeBuilds.delete(rootId);
        this.onRetired();
      },
    };
  }

  reclaimStep(rootId: number): boolean {
    const generation = this.deadGeneration(rootId);
    if (generation !== undefined) {
      this.handle.transaction(() =>
        this.database
          .prepare(
            `DELETE FROM path_entries WHERE id IN (
               SELECT id FROM path_entries WHERE root_id = ? AND generation = ? LIMIT ?)`
          )
          .run(rootId, generation, RECLAIM_DELETE_BATCH)
      );
      this.ftsMerge = 'start';
      return true;
    }
    if (this.ftsMerge !== 'done') {
      const pages = this.ftsMerge === 'start' ? -RECLAIM_FTS_MERGE_PAGES : RECLAIM_FTS_MERGE_PAGES;
      this.ftsMerge = 'continue';
      const before = this.totalChanges();
      this.database.exec(
        `INSERT INTO path_entries_fts(path_entries_fts, rank) VALUES ('merge', ${pages})`
      );
      // Per the FTS5 docs, fewer than two changes means the merge has finished.
      if (this.totalChanges() - before >= 2) return true;
      this.ftsMerge = 'done';
    }
    if (this.database.pragma('auto_vacuum', { simple: true }) === 2) {
      const free = this.freePages();
      if (free > 0) {
        this.database.pragma(`incremental_vacuum(${RECLAIM_VACUUM_PAGES})`);
        const left = this.freePages();
        if (left > 0 && left < free) return true;
      }
    }
    this.database.pragma('wal_checkpoint(TRUNCATE)');
    return false;
  }

  /** One superseded or discarded generation, found through the (root, generation) index. */
  private deadGeneration(rootId: number): number | undefined {
    const current = this.rootById(rootId)?.currentGeneration ?? 0;
    const building = this.activeBuilds.get(rootId) ?? Number.MAX_SAFE_INTEGER;
    const query = this.database.prepare(
      `SELECT generation FROM path_entries
       WHERE root_id = ? AND generation > ? AND generation < ? LIMIT 1`
    );
    const row = (query.get(rootId, 0, current) ?? query.get(rootId, current, building)) as
      | { generation: number }
      | undefined;
    return row?.generation;
  }

  private freePages(): number {
    return this.database.pragma('freelist_count', { simple: true }) as number;
  }

  private totalChanges(): number {
    return (this.database.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  }

  applyPublishedPatches(rootId: number, patches: readonly PathIndexPatch[]): void {
    if (patches.length === 0) return;
    const root = this.rootById(rootId);
    if (!root) throw new Error(`Cannot patch an unknown file-search root: ${rootId}`);
    if (root.currentGeneration === null) {
      throw new Error(`Cannot patch file-search root ${rootId} before its first generation`);
    }
    this.handle.transaction(() => this.applyPatches(rootId, root.currentGeneration!, patches));
  }

  searchPaths(
    rootKey: string,
    query: string,
    kinds: readonly PathEntryKind[],
    limit: number
  ): PathIndexStoreSearchResult {
    assertPathKinds(kinds);
    const root = this.rootByKey(rootKey);
    if (!root || root.currentGeneration === null) return { kind: 'not-ready' };

    const normalizedQuery = query.trim();
    const rows = normalizedQuery
      ? this.searchMatchingPaths(root, normalizedQuery, kinds, limit)
      : this.listPaths(root, kinds, limit);
    return { kind: 'ready', hits: rows.map(toPathSearchHit) };
  }

  private listPaths(root: RootRow, kinds: readonly PathEntryKind[], limit: number): PathRow[] {
    return this.handle.db
      .select({ relativePath: pathEntries.relativePath, kind: pathEntries.kind })
      .from(pathEntries)
      .where(
        and(
          eq(pathEntries.rootId, root.id),
          eq(pathEntries.generation, root.currentGeneration!),
          inArray(pathEntries.kind, [...kinds])
        )
      )
      .orderBy(sql`${pathEntries.relativePath} COLLATE NOCASE`, pathEntries.relativePath)
      .limit(limit)
      .all();
  }

  private searchMatchingPaths(
    root: RootRow,
    query: string,
    kinds: readonly PathEntryKind[],
    limit: number
  ): PathRow[] {
    const terms = pathSearchTerms(query);
    if (terms.length === 0) return this.searchPathsBySubstring(root, [query], kinds, limit);
    if (terms.some((term) => term.length < 3)) {
      return this.searchPathsBySubstring(root, terms, kinds, limit);
    }

    const kindClause = placeholders(kinds.length);
    const matchExpression = terms.map(quoteFtsTerm).join(' AND ');
    return this.database
      .prepare(
        `SELECT relative_path AS relativePath, kind
         FROM path_entries_fts
         WHERE path_entries_fts MATCH ?
           AND root_id = ?
           AND generation = ?
           AND kind IN (${kindClause})
         ORDER BY bm25(path_entries_fts, 0, 0, 0, 1, 2), relative_path COLLATE NOCASE
         LIMIT ?`
      )
      .all(matchExpression, root.id, root.currentGeneration, ...kinds, limit) as PathRow[];
  }

  private searchPathsBySubstring(
    root: RootRow,
    terms: readonly string[],
    kinds: readonly PathEntryKind[],
    limit: number
  ): PathRow[] {
    const termConditions = terms.map((term) =>
      or(
        sql<boolean>`instr(lower(${pathEntries.name}), lower(${term})) > 0`,
        sql<boolean>`instr(lower(${pathEntries.relativePath}), lower(${term})) > 0`
      )
    );
    return this.handle.db
      .select({ relativePath: pathEntries.relativePath, kind: pathEntries.kind })
      .from(pathEntries)
      .where(
        and(
          eq(pathEntries.rootId, root.id),
          eq(pathEntries.generation, root.currentGeneration!),
          inArray(pathEntries.kind, [...kinds]),
          ...termConditions
        )
      )
      .orderBy(
        sql`length(${pathEntries.name})`,
        sql`${pathEntries.relativePath} COLLATE NOCASE`,
        pathEntries.relativePath
      )
      .limit(limit)
      .all();
  }

  private applyPatches(
    rootId: number,
    generation: number,
    patches: readonly PathIndexPatch[]
  ): void {
    for (const patch of patches) {
      switch (patch.kind) {
        case 'upsert':
          this.insertEntries(rootId, generation, [patch.entry]);
          break;
        case 'delete-subtree':
          this.deleteSubtree(rootId, generation, patch.path);
          break;
        case 'delete-case-variants':
          for (const variant of this.caseVariants(rootId, generation, patch.path)) {
            this.deleteSubtree(rootId, generation, variant);
          }
          break;
        case 'replace-subtree':
          this.assertReplacementEntries(patch.path, patch.entries);
          this.deleteSubtree(rootId, generation, patch.path);
          this.insertEntries(rootId, generation, patch.entries);
          break;
      }
    }
  }

  private insertEntries(
    rootId: number,
    generation: number,
    entries: readonly PathIndexEntry[]
  ): void {
    if (entries.length === 0) return;
    this.handle.db
      .insert(pathEntries)
      .values(
        entries.map((entry) => ({
          rootId,
          generation,
          relativePath: entry.path,
          name: portableRelativePathBasename(entry.path),
          kind: entry.kind,
        }))
      )
      .onConflictDoUpdate({
        target: [pathEntries.rootId, pathEntries.generation, pathEntries.relativePath],
        set: { name: sql`excluded.name`, kind: sql`excluded.kind` },
      })
      .run();
  }

  private deleteSubtree(rootId: number, generation: number, subtree: PortableRelativePath): void {
    const pathCondition =
      subtree === ''
        ? undefined
        : or(
            eq(pathEntries.relativePath, subtree),
            and(
              gte(pathEntries.relativePath, `${subtree}/`),
              lt(pathEntries.relativePath, `${subtree}0`)
            )
          );
    this.handle.db
      .delete(pathEntries)
      .where(
        and(eq(pathEntries.rootId, rootId), eq(pathEntries.generation, generation), pathCondition)
      )
      .run();
  }

  /**
   * Spellings of `path` in the generation that differ only in the letter case of its last segment.
   * The name is spelled out one letter at a time, keeping the spellings some indexed path starts
   * with, so the cost follows the length of the name and not the size of the index.
   */
  private caseVariants(
    rootId: number,
    generation: number,
    path: PortableRelativePath
  ): PortableRelativePath[] {
    const name = portableRelativePathBasename(path);
    let spellings = [path.slice(0, path.length - name.length)];
    for (const letter of name) {
      spellings = spellings.flatMap((spelling) =>
        [letter, ...otherLetterCases(letter)]
          .map((next) => spelling + next)
          .filter((candidate) => this.hasPathStartingWith(rootId, generation, candidate))
      );
    }
    return spellings.filter((spelling) => spelling !== path) as PortableRelativePath[];
  }

  private hasPathStartingWith(rootId: number, generation: number, prefix: string): boolean {
    // The first path at or after the prefix starts with it whenever any path does.
    this.firstPathFrom ??= this.database.prepare(
      `SELECT relative_path AS relativePath, kind FROM path_entries
       WHERE root_id = ? AND generation = ? AND relative_path >= ?
       ORDER BY relative_path LIMIT 1`
    );
    return (
      this.firstPathFrom.get(rootId, generation, prefix)?.relativePath.startsWith(prefix) === true
    );
  }

  private assertReplacementEntries(
    subtree: PortableRelativePath,
    entries: readonly PathIndexEntry[]
  ): void {
    const prefix = subtree ? `${subtree}/` : '';
    for (const entry of entries) {
      if (subtree === '' || entry.path === subtree || entry.path.startsWith(prefix)) continue;
      throw new Error(`Replacement entry '${entry.path}' is outside subtree '${subtree}'`);
    }
  }

  private rootByKey(rootKey: string): RootRow | undefined {
    return this.handle.db
      .select()
      .from(registeredRoots)
      .where(eq(registeredRoots.rootKey, rootKey))
      .get();
  }

  private rootById(rootId: number): RootRow | undefined {
    return this.handle.db
      .select()
      .from(registeredRoots)
      .where(eq(registeredRoots.id, rootId))
      .get();
  }
}

function toStoredRoot(row: RootRow): StoredFileSearchRoot {
  return { id: row.id, rootKey: row.rootKey, rootPath: row.rootPath };
}

function toPathSearchHit(row: PathRow): PathSearchHit {
  const parsed = parsePortableRelativePath(row.relativePath);
  if (!parsed.success || (row.kind !== 'file' && row.kind !== 'directory')) {
    throw new Error(`Corrupt path-index row: ${row.relativePath}`);
  }
  return { path: parsed.data, kind: row.kind };
}

function pathSearchTerms(query: string): string[] {
  return query
    .split(/[\s\-_/]+/u)
    .map((term) => term.trim())
    .filter(Boolean);
}

function quoteFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function assertPathKinds(kinds: readonly PathEntryKind[]): void {
  if (kinds.length < 1) throw new Error('At least one path kind is required');
}
