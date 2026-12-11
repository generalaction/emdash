import { hostRefKey, type HostRef } from '@emdash/core/primitives/host/api';
import { isNotNull, sql } from 'drizzle-orm';
import {
  createWorkspaceRegistry,
  workspaceRegistryTable as workspaces,
} from '@core/features/workspaces/api/node/registry';
import type {
  WorkspaceCleanupPreview,
  WorkspaceCleanupReport,
  WorkspaceDatabaseSpace,
} from '@core/features/workspaces/api/registry-wire-contract';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { projects, tasks, type WorkspaceRow } from '@core/services/app-db/node/schema';
import { decodeWorkspaceHost } from './removal-affordances';

/**
 * The ids each Host reported in its latest full registry snapshot this session. An
 * untracked mirror row is the guard that keeps sync from re-adopting a record the
 * Host still lists, so cleanup only hard-deletes a row once its Host's snapshot no
 * longer contains it. `undefined` means no snapshot from that Host yet.
 */
export type HostRecordIndex = {
  recordIds(host: HostRef): ReadonlySet<string> | undefined;
};

export type WorkspaceCleanupRow = Pick<
  WorkspaceRow,
  | 'id'
  | 'kind'
  | 'location'
  | 'sshConnectionId'
  | 'parentId'
  | 'observedStatus'
  | 'deletionTombstone'
  | 'untrackedAt'
>;

export type WorkspaceCleanupInput = Readonly<{
  rows: readonly WorkspaceCleanupRow[];
  /** Every `tasks.workspace_id`, archived tasks included. */
  taskWorkspaceIds: ReadonlySet<string>;
  /** Every `projects.repository_workspace_id`, soft-deleted projects included. */
  projectWorkspaceIds: ReadonlySet<string>;
  hostRecords: HostRecordIndex;
}>;

export type WorkspaceCleanupSelection = {
  /** Live `missing` worktree rows to untrack, the same as the per-row Untrack action. */
  untrackIds: string[];
  /** Rows to hard-delete: already untracked, plus any of `untrackIds` the Host confirms gone. */
  purgeIds: string[];
  /** Untracked, unreferenced rows kept because their Host has not confirmed the record gone. */
  waitingForHostCount: number;
};

/**
 * Picks the rows an explicit cleanup may touch. Never selects a row that a task or a
 * project references, a row with a pending deletion tombstone (ADR 0006 owns those),
 * or a parent row of a row that stays.
 */
export function selectWorkspaceCleanup(input: WorkspaceCleanupInput): WorkspaceCleanupSelection {
  const referenced = (id: string) =>
    input.taskWorkspaceIds.has(id) || input.projectWorkspaceIds.has(id);
  const liveParentIds = new Set<string>();
  for (const row of input.rows) {
    if (row.untrackedAt === null && row.parentId !== null) liveParentIds.add(row.parentId);
  }

  const untrackIds: string[] = [];
  const purgeCandidates = new Set<string>();
  let waitingForHostCount = 0;
  for (const row of input.rows) {
    if (referenced(row.id) || row.deletionTombstone !== null) continue;
    const isUntracked = row.untrackedAt !== null;
    if (!isUntracked) {
      const isMissingWorktree = row.kind === 'worktree' && row.observedStatus === 'missing';
      if (!isMissingWorktree || liveParentIds.has(row.id)) continue;
      untrackIds.push(row.id);
    }
    if (hostConfirmsGone(row, input.hostRecords)) {
      purgeCandidates.add(row.id);
    } else if (isUntracked) {
      waitingForHostCount += 1;
    }
  }

  // A row stays when another row that stays still points at it as its parent.
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of input.rows) {
      if (row.parentId === null || purgeCandidates.has(row.id)) continue;
      if (purgeCandidates.delete(row.parentId)) changed = true;
    }
  }

  return {
    untrackIds,
    purgeIds: input.rows.flatMap((row) => (purgeCandidates.has(row.id) ? [row.id] : [])),
    waitingForHostCount,
  };
}

function hostConfirmsGone(row: WorkspaceCleanupRow, hostRecords: HostRecordIndex): boolean {
  const host = decodeWorkspaceHost(row);
  if (host === null) return false;
  const ids = hostRecords.recordIds(host);
  return ids !== undefined && !ids.has(row.id);
}

export function previewWorkspaceCleanup(
  db: AppDb,
  hostRecords: HostRecordIndex
): WorkspaceCleanupPreview {
  const selection = selectWorkspaceCleanup(loadCleanupInput(db, hostRecords));
  const untrack = new Set(selection.untrackIds);
  return {
    deletedRecords: selection.purgeIds.filter((id) => !untrack.has(id)).length,
    missingWorktrees: selection.untrackIds.length,
    waitingForHost: selection.waitingForHostCount,
    database: readDatabaseSpace(db),
  };
}

const CLEANUP_ID_CHUNK_SIZE = 500;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    result.push(items.slice(start, start + size));
  }
  return result;
}

/**
 * The user-triggered cleanup. Untracks and purges in one transaction through the
 * Registry verbs, then optionally runs `VACUUM` so the database file can shrink.
 * Nothing calls this automatically.
 */
export function runWorkspaceCleanup(
  db: AppDb,
  hostRecords: HostRecordIndex,
  options: { compactDatabase: boolean; now?: () => Date }
): WorkspaceCleanupReport {
  const now = (options.now ?? (() => new Date()))().toISOString();
  const registry = createWorkspaceRegistry(db, { now: () => now });
  const selection = db.transaction((tx) => {
    const selected = selectWorkspaceCleanup(loadCleanupInput(tx, hostRecords));
    // SQLite caps bound parameters per statement, and untrack and purge bind one per ID.
    for (const ids of chunks(selected.untrackIds, CLEANUP_ID_CHUNK_SIZE)) {
      registry.untrack(ids, now, undefined, tx);
    }
    for (const ids of chunks(selected.purgeIds, CLEANUP_ID_CHUNK_SIZE)) {
      registry.purge(ids, tx);
    }
    return selected;
  });
  if (selection.untrackIds.length > 0 || selection.purgeIds.length > 0) {
    appDbPokes.workspaces.poke({});
  }

  const untrack = new Set(selection.untrackIds);
  const report: WorkspaceCleanupReport = {
    deletedRecords: selection.purgeIds.filter((id) => !untrack.has(id)).length,
    missingWorktrees: selection.untrackIds.length,
    waitingForHost: selection.waitingForHostCount,
    compaction: { status: 'skipped' },
  };
  if (!options.compactDatabase) return report;

  const before = readDatabaseSpace(db);
  try {
    db.run(sql`VACUUM`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...report, compaction: { status: 'failed', message } };
  }
  const after = readDatabaseSpace(db);
  return {
    ...report,
    compaction: {
      status: 'done',
      bytesBefore: before.totalBytes,
      bytesAfter: after.totalBytes,
      bytesFreed: Math.max(0, before.totalBytes - after.totalBytes),
    },
  };
}

export function readDatabaseSpace(db: AppDb): WorkspaceDatabaseSpace {
  const pageSize = pragmaNumber(db, 'page_size');
  const pageCount = pragmaNumber(db, 'page_count');
  const freePages = pragmaNumber(db, 'freelist_count');
  return { totalBytes: pageSize * pageCount, freeBytes: pageSize * freePages };
}

function pragmaNumber(db: AppDb, name: 'page_size' | 'page_count' | 'freelist_count'): number {
  const row = db.get<Record<string, unknown>>(sql.raw(`PRAGMA ${name}`));
  const value = row?.[name];
  return typeof value === 'number' ? value : 0;
}

function loadCleanupInput(db: AppDb | DrizzleTx, hostRecords: HostRecordIndex) {
  // AppDb and its transaction share the query-builder surface used here.
  const source = db as unknown as AppDb;
  const rows = source
    .select({
      id: workspaces.id,
      kind: workspaces.kind,
      location: workspaces.location,
      sshConnectionId: workspaces.sshConnectionId,
      parentId: workspaces.parentId,
      observedStatus: workspaces.observedStatus,
      deletionTombstone: workspaces.deletionTombstone,
      untrackedAt: workspaces.untrackedAt,
    })
    .from(workspaces)
    .all();
  const taskWorkspaceIds = new Set(
    source
      .select({ id: tasks.workspaceId })
      .from(tasks)
      .where(isNotNull(tasks.workspaceId))
      .all()
      .flatMap(({ id }) => (id === null ? [] : [id]))
  );
  const projectWorkspaceIds = new Set(
    source
      .select({ id: projects.repositoryWorkspaceId })
      .from(projects)
      .where(isNotNull(projects.repositoryWorkspaceId))
      .all()
      .flatMap(({ id }) => (id === null ? [] : [id]))
  );
  return { rows, taskWorkspaceIds, projectWorkspaceIds, hostRecords };
}

/** In-memory index the registry sync service fills from each applied snapshot. */
export class HostRecordSnapshots implements HostRecordIndex {
  private readonly byHost = new Map<string, ReadonlySet<string>>();

  record(host: HostRef, ids: Iterable<string>): void {
    this.byHost.set(hostRefKey(host), new Set(ids));
  }

  forget(host: HostRef): void {
    this.byHost.delete(hostRefKey(host));
  }

  clear(): void {
    this.byHost.clear();
  }

  recordIds(host: HostRef): ReadonlySet<string> | undefined {
    return this.byHost.get(hostRefKey(host));
  }
}
