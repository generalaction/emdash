import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import { err, ok, type Result } from '@emdash/shared';
import { and, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import {
  tombstoneAttemptEpoch,
  type TombstoneTerminalStop,
} from '@core/primitives/reconcile/api/tombstone-attempts';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import {
  workspaces,
  type WorkspaceInsert,
  type WorkspaceRow,
} from '@core/services/app-db/node/schema';
import {
  stableWorkspacePathDisplay,
  storedWorkspacePathIdentityKey,
  workspacePathIdentityKey,
} from '../../workspace-path-identity';

export type WorkspaceHostIdentity = Readonly<{
  location: 'local' | 'remote';
  sshConnectionId: string | null;
}>;

export type WorkspaceObservation = Readonly<{
  path?: string | null;
  observedStatus?: WorkspaceRow['observedStatus'];
  // Host registry observations (ADR 0005): pushed by the records sync, refreshed
  // wholesale. Structural facts (kind, parentId, origin, host identity) are host-owned
  // there too, so they refresh rather than annotate.
  kind?: WorkspaceRow['kind'];
  parentId?: string | null;
  origin?: WorkspaceRow['origin'];
  location?: WorkspaceRow['location'];
  sshConnectionId?: string | null;
  observedGit?: WorkspaceRow['observedGit'];
  lastCreateOutcome?: WorkspaceRow['lastCreateOutcome'];
  lastRemovalAttempt?: WorkspaceRow['lastRemovalAttempt'];
  scriptOutcomes?: WorkspaceRow['scriptOutcomes'];
  runtimeOverlay?: WorkspaceRow['runtimeOverlay'];
  lastActivatedAt?: number | null;
  observedAt?: number | null;
  hostObservedAt?: number | null;
}>;

export type WorkspaceClaimInput = Readonly<{
  host: WorkspaceHostIdentity;
  record: WorkspaceRecord;
  config?: WorkspaceInsert['config'];
  observedAt?: number;
}>;

export type WorkspaceClaimError =
  | {
      type: 'workspace-identity-conflict';
      path: string;
      incomingId: string;
      conflictingId: string;
    }
  | { type: 'workspace-tombstoned'; workspaceId: string };

export type WorkspaceRetrackError =
  | WorkspaceClaimError
  | { type: 'workspace-not-tracked'; workspaceId: string };

export type WorkspaceRegistryOptions = {
  now?: () => string;
};

export type WorkspaceWriteOptions = Readonly<{
  /**
   * Caller has already validated path identity collisions on the target Host (and
   * normalized display path stability), so the per-row Host scan can be skipped.
   */
  pathChecked?: boolean;
}>;

export class WorkspaceRegistry {
  private readonly now: () => string;

  constructor(
    private readonly db: AppDb,
    options: WorkspaceRegistryOptions = {}
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  getLive(id: string, tx?: DrizzleTx): WorkspaceRow | undefined {
    const [row] = this.source(tx)
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.id, id), liveWorkspaces()))
      .limit(1)
      .all();
    return row;
  }

  /** Existing collisions remain intact and are returned oldest-first for explicit repair. */
  pathCollisions(tx?: DrizzleTx): WorkspaceRow[][] {
    const byIdentity = new Map<string, WorkspaceRow[]>();
    const rows = this.source(tx).select().from(workspaces).where(liveWorkspaces()).all();
    for (const row of rows) {
      if (row.location === null || row.path === null) continue;
      const key = storedWorkspacePathIdentityKey(row.location, row.sshConnectionId, row.path);
      const group = byIdentity.get(key) ?? [];
      group.push(row);
      byIdentity.set(key, group);
    }
    return [...byIdentity.values()]
      .filter((group) => group.length > 1)
      .map((group) => group.sort(compareWorkspaceRows));
  }

  /**
   * The oldest live row on the Host whose path has this identity. `excludingId` skips
   * one row, so a caller checking its own row also sees a pre-existing collision
   * partner even when its own row is the oldest.
   */
  findLiveByPath(
    location: NonNullable<WorkspaceRow['location']>,
    sshConnectionId: string | null,
    path: string,
    tx?: DrizzleTx,
    excludingId?: string
  ): WorkspaceRow | undefined {
    const key = workspacePathIdentityKey(path);
    return this.source(tx)
      .select()
      .from(workspaces)
      .where(liveWorkspacesOnHost({ location, sshConnectionId }))
      .all()
      .filter(
        (row) =>
          row.id !== excludingId && row.path !== null && workspacePathIdentityKey(row.path) === key
      )
      .sort(compareWorkspaceRows)[0];
  }

  /**
   * Claims one Host-acknowledged canonical record into the desktop Registry. Host
   * structural facts always win; the optional config is the caller-owned annotation.
   * An untracked canonical id is explicitly retracked, but a Tombstone is never
   * revived and a different live id at the same Host path is never repaired here.
   */
  claim(input: WorkspaceClaimInput, tx?: DrizzleTx): Result<WorkspaceRow, WorkspaceClaimError> {
    const source = this.source(tx);
    const existing = this.getAny(input.record.id, tx);
    if (existing?.deletionTombstone !== null && existing?.deletionTombstone !== undefined) {
      return err({ type: 'workspace-tombstoned', workspaceId: input.record.id });
    }
    if (existing && !sameWorkspaceHost(existing, input.host)) {
      return err({
        type: 'workspace-identity-conflict',
        path: input.record.path,
        incomingId: input.record.id,
        conflictingId: existing.id,
      });
    }

    const pathOwner = this.findLiveByPath(
      input.host.location,
      input.host.sshConnectionId,
      input.record.path,
      tx
    );
    if (pathOwner && pathOwner.id !== input.record.id) {
      return err({
        type: 'workspace-identity-conflict',
        path: input.record.path,
        incomingId: input.record.id,
        conflictingId: pathOwner.id,
      });
    }

    const observation = workspaceObservationFromRecord(
      input.record,
      input.host,
      input.observedAt ?? Date.now()
    );
    if (!existing) {
      return ok(
        this.insert(
          {
            id: input.record.id,
            type: input.host.location === 'remote' ? 'project-ssh' : 'local',
            ...observation,
            config: input.config ?? null,
            createdAt: new Date(input.record.createdAt).toISOString(),
          },
          tx
        )
      );
    }

    source
      .update(workspaces)
      .set({
        ...observation,
        ...(existing.path !== null && observation.path !== null && observation.path !== undefined
          ? { path: stableWorkspacePathDisplay(existing.path, observation.path) }
          : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
        untrackedAt: null,
        updatedAt: this.now(),
      })
      .where(eq(workspaces.id, input.record.id))
      .run();
    return ok(this.getAny(input.record.id, tx)!);
  }

  /**
   * Moves an existing mirror row to a different Host only after that Host returned the
   * same canonical UUID. This is the explicit Project-relink seam; Claim never changes
   * Host ownership and snapshots never call this method.
   */
  retrack(
    input: WorkspaceClaimInput,
    previousHost: WorkspaceHostIdentity,
    tx?: DrizzleTx
  ): Result<WorkspaceRow, WorkspaceRetrackError> {
    const existing = this.getLive(input.record.id, tx);
    if (!existing) {
      return err({ type: 'workspace-not-tracked', workspaceId: input.record.id });
    }
    if (existing.deletionTombstone !== null) {
      return err({ type: 'workspace-tombstoned', workspaceId: input.record.id });
    }
    if (!sameWorkspaceHost(existing, previousHost)) {
      return err({
        type: 'workspace-identity-conflict',
        path: input.record.path,
        incomingId: input.record.id,
        conflictingId: existing.id,
      });
    }

    const pathOwner = this.findLiveByPath(
      input.host.location,
      input.host.sshConnectionId,
      input.record.path,
      tx
    );
    if (pathOwner && pathOwner.id !== input.record.id) {
      return err({
        type: 'workspace-identity-conflict',
        path: input.record.path,
        incomingId: input.record.id,
        conflictingId: pathOwner.id,
      });
    }

    this.source(tx)
      .update(workspaces)
      .set({
        ...workspaceObservationFromRecord(input.record, input.host, input.observedAt ?? Date.now()),
        ...(existing.path !== null
          ? { path: stableWorkspacePathDisplay(existing.path, input.record.path) }
          : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
        untrackedAt: null,
        updatedAt: this.now(),
      })
      .where(eq(workspaces.id, input.record.id))
      .run();
    return ok(this.getAny(input.record.id, tx)!);
  }

  /** Records desktop intent before the corresponding Host worktree create settles. */
  recordCreationIntent(values: WorkspaceInsert, tx?: DrizzleTx): WorkspaceRow {
    return this.insert(values, tx);
  }

  adopt(values: WorkspaceInsert, tx?: DrizzleTx, options?: WorkspaceWriteOptions): WorkspaceRow {
    return this.insert({ ...values, config: null }, tx, options);
  }

  refresh(
    id: string,
    observation: WorkspaceObservation,
    tx?: DrizzleTx,
    options?: WorkspaceWriteOptions
  ): number {
    const { path, ...observed } = observation;
    if (observed.location === 'local') observed.sshConnectionId = null;
    let persistedPath = path;
    const hostChanging = observed.location !== undefined || observed.sshConnectionId !== undefined;
    if (!options?.pathChecked && ((path !== undefined && path !== null) || hostChanging)) {
      const current = this.getLive(id, tx);
      if (current) {
        const nextPath =
          path !== undefined
            ? path !== null && current.path !== null
              ? stableWorkspacePathDisplay(current.path, path)
              : path
            : current.path;
        if (path !== undefined) persistedPath = nextPath;
        const location = observed.location !== undefined ? observed.location : current.location;
        const sshConnectionId =
          observed.sshConnectionId !== undefined
            ? observed.sshConnectionId
            : current.sshConnectionId;
        // A refresh that writes the stored path string back on the same Host cannot
        // create or widen a collision, so only that case skips the per-Host scan
        // (ADR 0005 snapshots refresh every row; scanning each one was quadratic).
        // Any other write is checked against the target Host, including a new
        // spelling of the same identity: unique indexes compare exact strings.
        const unchanged =
          nextPath === current.path &&
          location === current.location &&
          sshConnectionId === current.sshConnectionId;
        if (location && nextPath !== null && !unchanged) {
          const owner = this.findLiveByPath(location, sshConnectionId, nextPath, tx, id);
          if (owner) throw workspacePathCollision(nextPath, id, owner.id);
        }
      }
    }
    return this.source(tx)
      .update(workspaces)
      .set({
        ...observed,
        ...(persistedPath !== undefined ? { path: persistedPath } : {}),
        updatedAt: this.now(),
      })
      .where(and(eq(workspaces.id, id), liveWorkspaces()))
      .run().changes;
  }

  updateConfig(id: string, config: WorkspaceInsert['config'], tx?: DrizzleTx): number {
    return this.source(tx)
      .update(workspaces)
      .set({ config, updatedAt: this.now() })
      .where(eq(workspaces.id, id))
      .run().changes;
  }

  /**
   * Marks one live row with a durable deletion tombstone (ADR 0006). Atomic and
   * first-writer-wins: the guard on a null `deletionTombstone` makes zero rows updated
   * mean "already tombstoned" (or no longer live), so a UI double-fire never overwrites
   * the frozen options. The row stays live — the visible pending state.
   */
  tombstone(
    id: string,
    tombstone: NonNullable<WorkspaceRow['deletionTombstone']>,
    tx?: DrizzleTx
  ): number {
    return this.source(tx)
      .update(workspaces)
      .set({ deletionTombstone: tombstone, updatedAt: this.now() })
      .where(and(eq(workspaces.id, id), liveWorkspaces(), isNull(workspaces.deletionTombstone)))
      .run().changes;
  }

  /**
   * The durable half of the Retry affordance (ADR 0006): advances the tombstone's
   * attempt epoch on the row itself, so the recorded terminal stop from the previous
   * epoch goes inert — durably. A registry sync restoring the host-written mark or an
   * app restart can never resurrect the cleared stop. Zero rows updated means no live
   * tombstoned row — a no-op.
   */
  retryTombstone(id: string, tx?: DrizzleTx): number {
    const row = this.getLive(id, tx);
    const tombstone = row?.deletionTombstone;
    if (!row || !tombstone) return 0;
    return this.source(tx)
      .update(workspaces)
      .set({
        deletionTombstone: { ...tombstone, attemptEpoch: tombstoneAttemptEpoch(tombstone) + 1 },
        updatedAt: this.now(),
      })
      .where(and(eq(workspaces.id, id), liveWorkspaces()))
      .run().changes;
  }

  /**
   * Records the durable terminal stop for one sweep attempt, tagged with the epoch
   * the attempt ran in. Epoch-guarded: a Retry that already advanced the epoch
   * invalidates the stale stop, so it is discarded rather than written.
   */
  recordTombstoneTerminalStop(id: string, stop: TombstoneTerminalStop, tx?: DrizzleTx): number {
    const row = this.getLive(id, tx);
    const tombstone = row?.deletionTombstone;
    if (!row || !tombstone) return 0;
    if (stop.epoch !== tombstoneAttemptEpoch(tombstone)) return 0;
    return this.source(tx)
      .update(workspaces)
      .set({
        deletionTombstone: { ...tombstone, terminalStop: stop },
        updatedAt: this.now(),
      })
      .where(and(eq(workspaces.id, id), liveWorkspaces()))
      .run().changes;
  }

  untrack(
    ids: readonly string[],
    untrackedAt: string,
    observation?: Partial<Pick<WorkspaceObservation, 'observedStatus' | 'observedAt'>>,
    tx?: DrizzleTx
  ): number {
    if (ids.length === 0) return 0;
    return this.source(tx)
      .update(workspaces)
      .set({
        untrackedAt,
        ...observation,
        updatedAt: this.now(),
      })
      .where(and(inArray(workspaces.id, [...ids]), liveWorkspaces()))
      .run().changes;
  }

  purge(ids: readonly string[], tx?: DrizzleTx): number {
    if (ids.length === 0) return 0;
    const source = this.source(tx);
    const tracked = source
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(inArray(workspaces.id, [...ids]), liveWorkspaces()))
      .all();
    if (tracked.length > 0) {
      throw new Error(
        `Registry rows must be untracked before purge: ${tracked.map(({ id }) => id).join(', ')}`
      );
    }
    return source
      .delete(workspaces)
      .where(inArray(workspaces.id, [...ids]))
      .run().changes;
  }

  private source(tx?: DrizzleTx): AppDb {
    // AppDb and its transaction expose the same query-builder surface used by
    // this module; Drizzle does not publish a shared structural type for it.
    return (tx ?? this.db) as unknown as AppDb;
  }

  private getAny(id: string, tx?: DrizzleTx): WorkspaceRow | undefined {
    return this.source(tx).select().from(workspaces).where(eq(workspaces.id, id)).limit(1).get();
  }

  private insert(
    values: WorkspaceInsert,
    tx?: DrizzleTx,
    options?: WorkspaceWriteOptions
  ): WorkspaceRow {
    const now = this.now();
    if (!options?.pathChecked && values.path && values.location) {
      const owner = this.findLiveByPath(
        values.location,
        values.sshConnectionId ?? null,
        values.path,
        tx
      );
      if (owner && owner.id !== values.id) {
        throw workspacePathCollision(values.path, values.id, owner.id);
      }
    }
    return this.source(tx)
      .insert(workspaces)
      .values({
        ...values,
        createdAt: values.createdAt ?? now,
        updatedAt: values.updatedAt ?? now,
        untrackedAt: null,
      })
      .returning()
      .get();
  }
}

function compareWorkspaceRows(left: WorkspaceRow, right: WorkspaceRow): number {
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

function workspacePathCollision(path: string, incomingId: string, conflictingId: string): Error {
  return new Error(
    `Workspace path identity collision at '${path}': '${incomingId}' conflicts with '${conflictingId}'`
  );
}

export function workspaceObservationFromRecord(
  record: WorkspaceRecord,
  host: WorkspaceHostIdentity,
  observedAt: number
): WorkspaceObservation {
  return {
    kind: record.kind,
    path: record.path,
    parentId: record.parentId,
    origin: record.origin,
    observedStatus: record.observedStatus,
    observedGit: record.git === null ? null : { version: '2', ...record.git },
    lastCreateOutcome:
      record.lastCreateOutcome === null ? null : { version: '1', ...record.lastCreateOutcome },
    lastRemovalAttempt:
      record.lastRemovalAttempt === null ? null : { version: '1', ...record.lastRemovalAttempt },
    scriptOutcomes: null,
    runtimeOverlay: record.runtime === null ? null : { version: '1', ...record.runtime },
    lastActivatedAt: record.lastActivatedAt,
    observedAt,
    hostObservedAt: record.lastObservedAt,
    location: host.location,
    sshConnectionId: host.sshConnectionId,
  };
}

function sameWorkspaceHost(
  row: Pick<WorkspaceRow, 'location' | 'sshConnectionId'>,
  host: WorkspaceHostIdentity
): boolean {
  return row.location === host.location && row.sshConnectionId === host.sshConnectionId;
}

export function createWorkspaceRegistry(
  db: AppDb,
  options?: WorkspaceRegistryOptions
): WorkspaceRegistry {
  return new WorkspaceRegistry(db, options);
}

export function liveWorkspaces(): SQL {
  return isNull(workspaces.untrackedAt);
}

export function liveWorkspacesOnHost(host: WorkspaceHostIdentity): SQL | undefined {
  return and(
    liveWorkspaces(),
    eq(workspaces.location, host.location),
    // Local paths are unique regardless of any legacy SSH connection id on the row.
    host.location === 'local'
      ? undefined
      : host.sshConnectionId === null
        ? isNull(workspaces.sshConnectionId)
        : eq(workspaces.sshConnectionId, host.sshConnectionId)
  );
}

export function isAnnotatedWorkspace(row: {
  config: unknown | null;
  hasTaskLink?: boolean;
  isProjectRepository?: boolean;
}): boolean {
  return row.config !== null || row.hasTaskLink === true || row.isProjectRepository === true;
}

/** Read-side table export. All mutations must go through `WorkspaceRegistry`. */
export const workspaceRegistryTable = workspaces;
