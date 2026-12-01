import type { WorkspaceRecords } from '@emdash/core/runtimes/workspace-registry/api';
import { isDeepEqual } from '@emdash/shared';
import { and, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm';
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
  assertNoIdentityConflicts(input.host, hostRows, input.records);
  releaseMovedPaths(tx, hostRows, input.records);
  const counts: ApplyWorkspaceRegistrySnapshotResult = {
    adopted: 0,
    refreshed: 0,
    markedMissing: 0,
    untracked: 0,
    purgedTombstones: 0,
  };

  const recordList = Object.values(input.records);
  const unknownIds = recordList.flatMap((record) =>
    hostRowsById.has(record.id) ? [] : [record.id]
  );
  const { tombstoned, otherLiveById } = loadUnknownRecords(tx, unknownIds);
  const seen = new Set<string>();
  for (const record of recordList) {
    seen.add(record.id);
    // Desktop untracking is durable: a delivery never resurrects a tombstoned row.
    if (tombstoned.has(record.id)) continue;
    // Matching is a primary-key lookup on the preserved workspace UUID — the host
    // already resolved moves and adoptions; no path or admin-name matching here.
    const existing = hostRowsById.get(record.id) ?? otherLiveById.get(record.id);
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
      const adopted = registry.adopt(
        {
          id: record.id,
          type: input.host.location === 'remote' ? 'project-ssh' : 'local',
          ...observation,
          createdAt: new Date(record.createdAt).toISOString(),
        },
        tx,
        { pathChecked: true }
      );
      counts.adopted += 1;
      hostRowsById.set(record.id, {
        ...adopted,
        storedObservedJson: OBSERVED_JSON_COLUMNS.reduce(
          (mask, column, index) =>
            adopted[column] === null || adopted[column] === undefined ? mask : mask | (1 << index),
          0
        ),
      });
      continue;
    }
    if (observationUnchanged(existing, observation)) continue;
    registry.refresh(record.id, observation, tx, { pathChecked: true });
    counts.refreshed += 1;
  }

  const unmatchedRows = hostRows.filter((row) => !seen.has(row.id));
  const annotationCandidateIds = unmatchedRows.flatMap((row) =>
    row.deletionTombstone === null && row.config === null ? [row.id] : []
  );
  const annotations = loadWorkspaceAnnotations(tx, annotationCandidateIds);

  for (const row of unmatchedRows) {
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

const UNKNOWN_ID_CHUNK_SIZE = 500;

function loadUnknownRecords(
  tx: DrizzleTx,
  unknownIds: string[]
): { tombstoned: Set<string>; otherLiveById: Map<string, HostRow> } {
  const tombstoned = new Set<string>();
  const otherLiveById = new Map<string, HostRow>();
  // SQLite caps bound parameters per statement; query in chunks.
  const rows: HostRow[] = [];
  for (let start = 0; start < unknownIds.length; start += UNKNOWN_ID_CHUNK_SIZE) {
    rows.push(
      ...tx
        .select({ ...getTableColumns(workspaces), storedObservedJson: storedObservedJsonMask })
        .from(workspaces)
        .where(inArray(workspaces.id, unknownIds.slice(start, start + UNKNOWN_ID_CHUNK_SIZE)))
        .all()
    );
  }
  for (const row of rows) {
    if (row.untrackedAt !== null) {
      tombstoned.add(row.id);
    } else {
      otherLiveById.set(row.id, row);
    }
  }
  return { tombstoned, otherLiveById };
}

function assertNoIdentityConflicts(
  host: WorkspaceHostIdentity,
  rows: readonly WorkspaceRow[],
  records: WorkspaceRecords
): void {
  const ownersByPath = new Map<string, Set<string>>();
  const rowById = new Map(rows.map((row) => [row.id, row]));
  for (const row of rows) {
    if (row.path === null) continue;
    const key = workspacePathIdentityKey(row.path);
    let owners = ownersByPath.get(key);
    if (!owners) {
      owners = new Set();
      ownersByPath.set(key, owners);
    }
    owners.add(row.id);
  }
  // A known id may legitimately move. Release its old observed path in the
  // preflight model before checking the full incoming assignment.
  for (const record of Object.values(records)) {
    const previous = rowById.get(record.id);
    if (previous?.path) {
      ownersByPath.get(workspacePathIdentityKey(previous.path))?.delete(record.id);
    }
  }
  const incomingOwnerByPath = new Map<string, string>();
  for (const record of Object.values(records)) {
    const pathKey = workspacePathIdentityKey(record.path);
    const incomingConflict = incomingOwnerByPath.get(pathKey);
    if (incomingConflict !== undefined && incomingConflict !== record.id) {
      throw new WorkspaceIdentityConflictError(host, record.path, record.id, incomingConflict);
    }
    const previous = rowById.get(record.id);
    const inPlaceUnchanged =
      previous?.path !== null &&
      previous?.path !== undefined &&
      stableWorkspacePathDisplay(previous.path, record.path) === previous.path;
    if (!inPlaceUnchanged) {
      const existingOwners = ownersByPath.get(pathKey);
      if (existingOwners) {
        for (const conflictingId of existingOwners) {
          if (conflictingId !== record.id) {
            throw new WorkspaceIdentityConflictError(host, record.path, record.id, conflictingId);
          }
        }
      }
    }
    incomingOwnerByPath.set(pathKey, record.id);
  }
}
