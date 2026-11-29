import type { WorkspaceRecords } from '@emdash/core/runtimes/workspace-registry/api';
import { isDeepEqual } from '@emdash/shared';
import { and, eq, getTableColumns, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  createWorkspaceRegistry,
  isAnnotatedWorkspace,
  liveWorkspaces,
  workspaceObservationFromRecord,
  workspaceRegistryTable as workspaces,
  type WorkspaceHostIdentity,
  type WorkspaceObservation,
  type WorkspaceRegistry,
} from '@core/features/workspaces/api/node/registry';
import {
  stableWorkspacePathDisplay,
  workspacePathIdentityKey,
} from '@core/features/workspaces/api/workspace-path-identity';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { type WorkspaceRow } from '@core/services/app-db/node/schema';
import { loadWorkspaceAnnotations } from './workspace-annotations';

export interface ApplyWorkspaceRegistrySnapshotInput {
  db: AppDb;
  host: WorkspaceHostIdentity;
  records: WorkspaceRecords;
  /** Epoch-ms observation override; otherwise each record retains its Host observation stamp. */
  observedAt?: number;
}

export interface ApplyWorkspaceRegistrySnapshotResult {
  adopted: number;
  refreshed: number;
  markedMissing: number;
  untracked: number;
  /** Tombstoned rows whose host record this delivery confirmed gone (ADR 0006). */
  purgedTombstones: number;
}

export class WorkspaceIdentityConflictError extends Error {
  readonly name = 'WorkspaceIdentityConflictError';

  constructor(
    readonly host: WorkspaceHostIdentity,
    readonly path: string,
    readonly incomingId: string,
    readonly conflictingId: string
  ) {
    super(
      `Workspace identity conflict at '${path}': Host delivered '${incomingId}', desktop has '${conflictingId}'`
    );
  }

  fingerprint(): string {
    return [
      this.host.location,
      this.host.sshConnectionId ?? 'local',
      workspacePathIdentityKey(this.path),
      this.incomingId,
      this.conflictingId,
    ].join('\u0000');
  }
}

/**
 * Converges the desktop workspace mirror toward one host's registry (ADR 0005): every
 * `records` delivery applies as a single idempotent transaction through the registry
 * sole-writer verbs — refresh matches by id, adopt unknowns, sweep unmatched rows
 * through the missing rules. Observations (the git block, create outcome, runtime
 * overlay included) overwrite wholesale; annotations are never touched. Callers must
 * only invoke this after a successful read: an unreachable host sweeps nothing.
 */
export async function applyWorkspaceRegistrySnapshot(
  input: ApplyWorkspaceRegistrySnapshotInput
): Promise<ApplyWorkspaceRegistrySnapshotResult> {
  const now = new Date().toISOString();
  const registry = createWorkspaceRegistry(input.db, { now: () => now });
  const result = input.db.transaction((tx) =>
    applyWorkspaceRegistrySnapshotTx(tx, input, registry, now)
  );
  if (Object.values(result).some((count) => count > 0)) appDbPokes.workspaces.poke({});
  return result;
}

function applyWorkspaceRegistrySnapshotTx(
  tx: DrizzleTx,
  input: ApplyWorkspaceRegistrySnapshotInput,
  registry: WorkspaceRegistry,
  now: string
): ApplyWorkspaceRegistrySnapshotResult {
  const observedAt = input.observedAt ?? Date.now();
  const hostRows = loadLiveHostRows(tx, input.host);
  const hostRowsById = new Map(hostRows.map((row) => [row.id, row]));
  const annotations = loadWorkspaceAnnotations(
    tx,
    hostRows.map((row) => row.id)
  );
  assertNoIdentityConflicts(input.host, hostRows, input.records);
  releaseMovedPaths(tx, hostRows, input.records);
  const counts: ApplyWorkspaceRegistrySnapshotResult = {
    adopted: 0,
    refreshed: 0,
    markedMissing: 0,
    untracked: 0,
    purgedTombstones: 0,
  };

  const tombstoned = loadTombstonedIds(
    tx,
    Object.values(input.records).map((record) => record.id)
  );
  const seen = new Set<string>();
  for (const record of Object.values(input.records)) {
    seen.add(record.id);
    // Desktop untracking is durable: a delivery never resurrects a tombstoned row.
    if (tombstoned.has(record.id)) continue;
    // Matching is a primary-key lookup on the preserved workspace UUID — the host
    // already resolved moves and adoptions; no path or admin-name matching here.
    const existing = hostRowsById.get(record.id) ?? registry.getLive(record.id, tx);
    const observation = {
      ...workspaceObservationFromRecord(
        record,
        input.host,
        input.observedAt ?? record.lastObservedAt
      ),
      path:
        existing?.path !== undefined && existing.path !== null
          ? stableWorkspacePathDisplay(existing.path, record.path)
          : record.path,
    };
    if (existing === undefined) {
      registry.adopt(
        {
          id: record.id,
          type: input.host.location === 'remote' ? 'project-ssh' : 'local',
          ...observation,
          createdAt: new Date(record.createdAt).toISOString(),
        },
        tx
      );
      counts.adopted += 1;
      continue;
    }
    if (observationUnchanged(existing, observation)) continue;
    registry.refresh(record.id, observation, tx);
    counts.refreshed += 1;
  }

  for (const row of hostRows) {
    if (seen.has(row.id)) continue;
    // Purge-on-mirror-confirmed-gone (ADR 0006): the delivery is the host's full
    // snapshot, so a live tombstoned row absent from it has converged — the pending
    // deletion completed (or the record never existed). The untrack is the purge;
    // annotation never keeps a row the user already deleted visible as missing.
    if (row.deletionTombstone !== null) {
      registry.untrack([row.id], now, undefined, tx);
      counts.purgedTombstones += 1;
      continue;
    }
    const annotated = isAnnotatedWorkspace({
      config: row.config,
      hasTaskLink: annotations.taskWorkspaceIds.has(row.id),
      isProjectRepository: annotations.projectRepositoryWorkspaceIds.has(row.id),
    });
    if (annotated) {
      // Annotated rows stay visible as missing until the user acts.
      if (row.observedStatus !== 'missing' || row.observedAt === null) {
        registry.refresh(row.id, { observedStatus: 'missing', observedAt }, tx);
        counts.markedMissing += 1;
      }
    } else {
      // Pure mirror entries follow the mirror.
      registry.untrack([row.id], now, undefined, tx);
      counts.untracked += 1;
    }
  }

  return counts;
}

/**
 * A full snapshot may contain a valid path swap, or move a known record away before
 * an unknown record takes its old path. Release all moved paths as one first phase so
 * SQLite's live-path unique index cannot make the outcome depend on record order.
 * The surrounding transaction restores every path if a later write fails.
 */
function releaseMovedPaths(
  tx: DrizzleTx,
  rows: readonly WorkspaceRow[],
  records: WorkspaceRecords
): void {
  const incomingPathById = new Map(
    Object.values(records).map((record) => [record.id, record.path])
  );
  const movedIds = rows.flatMap((row) => {
    const incomingPath = incomingPathById.get(row.id);
    return incomingPath !== undefined &&
      (row.path === null ||
        workspacePathIdentityKey(incomingPath) !== workspacePathIdentityKey(row.path))
      ? [row.id]
      : [];
  });
  if (movedIds.length === 0) return;
  tx.update(workspaces).set({ path: null }).where(inArray(workspaces.id, movedIds)).run();
}

/**
 * Versioned JSON observation columns. A stored value that no longer decodes (corrupt,
 * or a version without an upgrade path) reads as null, so the raw column's presence
 * is loaded alongside to tell it apart from a stored SQL NULL.
 */
const OBSERVED_JSON_COLUMNS = [
  'observedGit',
  'lastCreateOutcome',
  'lastRemovalAttempt',
  'scriptOutcomes',
  'runtimeOverlay',
] as const satisfies readonly (keyof WorkspaceRow)[];

type HostRow = WorkspaceRow & {
  /** Bit i is set when OBSERVED_JSON_COLUMNS[i] holds a non-NULL stored value. */
  storedObservedJson?: number;
};

const storedObservedJsonMask = sql<number>`(${sql.join(
  OBSERVED_JSON_COLUMNS.map(
    (key, index) => sql`(${workspaces[key]} IS NOT NULL) * ${sql.raw(String(1 << index))}`
  ),
  sql` + `
)})`.mapWith(Number);

/** True when refreshing `existing` with `observation` would persist nothing new. */
function observationUnchanged(existing: HostRow, observation: WorkspaceObservation): boolean {
  return Object.entries(observation).every(([key, value]) => {
    const stored = existing[key as keyof WorkspaceRow];
    if (!isDeepEqual(stored, value)) return false;
    const jsonIndex = (OBSERVED_JSON_COLUMNS as readonly string[]).indexOf(key);
    // An undecodable stored value equals nothing: write the observation over it.
    return !(
      stored === null &&
      jsonIndex >= 0 &&
      (existing.storedObservedJson ?? 0) & (1 << jsonIndex)
    );
  });
}

function loadLiveHostRows(tx: DrizzleTx, host: WorkspaceHostIdentity): HostRow[] {
  const hostIdentity =
    host.sshConnectionId === null
      ? isNull(workspaces.sshConnectionId)
      : eq(workspaces.sshConnectionId, host.sshConnectionId);
  return tx
    .select({ ...getTableColumns(workspaces), storedObservedJson: storedObservedJsonMask })
    .from(workspaces)
    .where(and(liveWorkspaces(), eq(workspaces.location, host.location), hostIdentity))
    .all();
}

function loadTombstonedIds(tx: DrizzleTx, recordIds: string[]): Set<string> {
  if (recordIds.length === 0) return new Set();
  const rows = tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(inArray(workspaces.id, recordIds), isNotNull(workspaces.untrackedAt)))
    .all();
  return new Set(rows.map((row) => row.id));
}

function assertNoIdentityConflicts(
  host: WorkspaceHostIdentity,
  rows: readonly WorkspaceRow[],
  records: WorkspaceRecords
): void {
  const ownerByPath = new Map<string, string>();
  const rowById = new Map(rows.map((row) => [row.id, row]));
  for (const row of rows) {
    if (row.path !== null) ownerByPath.set(workspacePathIdentityKey(row.path), row.id);
  }
  // A known id may legitimately move. Release its old observed path in the
  // preflight model before checking the full incoming assignment.
  for (const record of Object.values(records)) {
    const previous = rowById.get(record.id);
    if (previous?.path) {
      const previousKey = workspacePathIdentityKey(previous.path);
      if (ownerByPath.get(previousKey) === record.id) ownerByPath.delete(previousKey);
    }
  }
  for (const record of Object.values(records)) {
    const pathKey = workspacePathIdentityKey(record.path);
    const conflictingId = ownerByPath.get(pathKey);
    if (conflictingId !== undefined && conflictingId !== record.id) {
      throw new WorkspaceIdentityConflictError(host, record.path, record.id, conflictingId);
    }
    ownerByPath.set(pathKey, record.id);
  }
}
