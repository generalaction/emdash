import type {
  ConversationRecord,
  ConversationRecords,
} from '@emdash/core/runtimes/conversations/api';
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  conversationRegistryTable as conversations,
  createConversationRegistry,
  isAnnotatedConversation,
  liveConversations,
  type ConversationRegistry,
} from '@core/features/conversations/api/node/registry';
import type { ConversationConfig, ConversationEvent } from '@core/primitives/conversations/api';
import type { AppDb, DrizzleTx } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import type { ConversationRow } from '@core/services/app-db/node/schema';
import { conversationWireEvents } from '../event-host';

export type ConversationHostIdentity = Readonly<{
  location: 'local' | 'remote';
  sshConnectionId: string | null;
}>;

export interface ApplyConversationSnapshotInput {
  db: AppDb;
  host: ConversationHostIdentity;
  records: ConversationRecords;
  /** Host-side observation time; defaults to now. */
  observedAt?: string;
}

export interface ApplyConversationSnapshotResult {
  adopted: number;
  refreshed: number;
  markedMissing: number;
  untracked: number;
  /** Tombstoned rows whose host record this delivery confirmed gone (ADR 0006). */
  purgedTombstones: number;
}

/**
 * Converges the client conversation registry toward one host's index (spec §5.3): the
 * authoritative snapshot applies in a single transaction through registry verbs — refresh
 * matches, adopt unknowns, sweep unmatched rows through the missing rules. Scope is per
 * host; the cache is never the authority (`conv.cache-not-authority`), so observations
 * overwrite wholesale. Callers must only invoke this after a *successful* index read: an
 * unreachable host marks nothing missing (positive assertion, spec §5.4).
 */
export async function applyConversationSnapshot(
  input: ApplyConversationSnapshotInput
): Promise<ApplyConversationSnapshotResult> {
  const now = new Date().toISOString();
  const registry = createConversationRegistry(input.db, { now: () => now });
  const { result, changedEvents } = input.db.transaction((tx) =>
    applyConversationSnapshotTx(tx, input, registry, now)
  );
  appDbPokes.conversations.poke({});
  for (const event of changedEvents) {
    conversationWireEvents.emit(undefined, event);
  }
  return result;
}

type ChangedConversationEvent = Extract<ConversationEvent, { type: 'changed' }>;

function applyConversationSnapshotTx(
  tx: DrizzleTx,
  input: ApplyConversationSnapshotInput,
  registry: ConversationRegistry,
  now: string
): { result: ApplyConversationSnapshotResult; changedEvents: ChangedConversationEvent[] } {
  const observedAt = input.observedAt ?? now;
  const hostFilter = and(
    eq(conversations.location, input.host.location),
    input.host.sshConnectionId === null
      ? isNull(conversations.sshConnectionId)
      : eq(conversations.sshConnectionId, input.host.sshConnectionId)
  )!;
  // Compare config as stored. Decoding the versioned column may upgrade it or strip
  // unknown fields, hiding a difference that the old unconditional refresh repaired.
  const rows = tx.all<HostRow>(sql`
    SELECT id, task_id AS taskId, title, provider, type, config, cwd,
           workspace_path AS workspacePath, provider_session_id AS providerSessionId,
           id_regime AS idRegime, last_session_activity_at AS lastSessionActivityAt,
           created_at AS createdAt, updated_at AS updatedAt, observed_status AS observedStatus,
           last_observed_at AS lastObservedAt, deletion_tombstone AS deletionTombstone
    FROM ${conversations} WHERE ${and(liveConversations(), hostFilter)}`);
  const remaining = new Map(rows.map((row) => [row.id, row]));
  let needsStamp = false;
  const counts: ApplyConversationSnapshotResult = {
    adopted: 0,
    refreshed: 0,
    markedMissing: 0,
    untracked: 0,
    purgedTombstones: 0,
  };
  const changedEvents: ChangedConversationEvent[] = [];

  for (const record of Object.values(input.records)) {
    const row = remaining.get(record.conversationId);
    remaining.delete(record.conversationId);
    const observation = observationFor(record, input.host, observedAt);
    if (row && sameObservation(row, observation)) {
      needsStamp ||= row.lastObservedAt !== observedAt;
      counts.refreshed++;
      continue;
    }
    // Unknown in this host, changed, or duplicate within the delivery: read the decoded
    // live row so diffTaskLinkedConversation sees projectId and decoded config.
    const existing = registry.getLive(record.conversationId, tx);
    if (existing === undefined) {
      registry.adopt(
        {
          id: record.conversationId,
          ...observation,
        },
        tx
      );
      counts.adopted += 1;
      continue;
    }
    registry.refresh(record.conversationId, observation, tx);
    counts.refreshed += 1;
    const event = diffTaskLinkedConversation(existing, observation);
    if (event) changedEvents.push(event);
  }

  for (const row of remaining.values()) {
    // Purge-on-mirror-confirmed-gone (ADR 0006): the delivery is the host's full
    // index, so a live tombstoned row absent from it has converged — the pending
    // deletion completed (or the record never existed). The untrack is the purge;
    // annotation never keeps a row the user already deleted visible as missing.
    if (
      row.deletionTombstone !== null &&
      conversations.deletionTombstone.mapFromDriverValue(row.deletionTombstone) !== null
    ) {
      registry.untrack([row.id], now, tx);
      counts.purgedTombstones += 1;
      continue;
    }
    if (isAnnotatedConversation(row)) {
      // Task-linked records stay visible in their task as missing until the user acts.
      if (row.observedStatus !== 'missing') {
        registry.refresh(row.id, { observedStatus: 'missing', lastObservedAt: observedAt }, tx);
      } else {
        needsStamp ||= row.lastObservedAt !== observedAt;
      }
      counts.markedMissing += 1;
    } else {
      // Pure mirror entries follow the mirror.
      registry.untrack([row.id], now, tx);
      counts.untracked += 1;
    }
  }

  if (needsStamp) registry.stampObservations(hostFilter, observedAt, tx);
  return { result: counts, changedEvents };
}

function diffTaskLinkedConversation(
  existing: ConversationRow,
  next: ReturnType<typeof observationFor>
): ChangedConversationEvent | null {
  if (existing.taskId === null || existing.projectId === null) return null;
  const changes: ChangedConversationEvent['changes'] = {};
  if (existing.title !== next.title) changes.title = next.title;
  if (existing.providerSessionId !== next.providerSessionId) {
    changes.sessionId = next.providerSessionId ?? undefined;
  }
  if (existing.lastSessionActivityAt !== next.lastSessionActivityAt) {
    changes.lastInteractedAt = next.lastSessionActivityAt;
  }
  const prevOptions = existing.config?.type === 'acp' ? existing.config.options : undefined;
  const nextOptions = next.config?.type === 'acp' ? next.config.options : undefined;
  if (!sameOptions(prevOptions, nextOptions)) {
    changes.options = nextOptions;
  }
  const prevModel = existing.config?.type === 'pty' ? existing.config.model : undefined;
  const nextModel = next.config?.type === 'pty' ? next.config.model : undefined;
  if (prevModel !== nextModel) changes.model = nextModel;
  const prevAutoApprove = existing.config?.type === 'pty' ? existing.config.autoApprove : undefined;
  const nextAutoApprove = next.config?.type === 'pty' ? next.config.autoApprove : undefined;
  if (prevAutoApprove !== nextAutoApprove) changes.autoApprove = nextAutoApprove;

  if (Object.keys(changes).length === 0) return null;
  return {
    type: 'changed',
    conversationId: existing.id,
    taskId: existing.taskId,
    projectId: existing.projectId,
    changes,
  };
}

function sameOptions(
  left: Record<string, string | boolean> | undefined,
  right: Record<string, string | boolean> | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => left[key] === right[key]);
}

type Observation = ReturnType<typeof observationFor>;
type HostRow = Pick<
  ConversationRow,
  Exclude<keyof Observation, 'location' | 'sshConnectionId' | 'config'> | 'id' | 'taskId'
> & { config: string | null; deletionTombstone: string | null };

function sameObservation(row: HostRow, next: Observation): boolean {
  return (
    row.observedStatus === 'present' &&
    row.title === next.title &&
    row.updatedAt === next.updatedAt &&
    row.provider === next.provider &&
    row.type === next.type &&
    row.createdAt === next.createdAt &&
    row.cwd === next.cwd &&
    row.workspacePath === next.workspacePath &&
    row.providerSessionId === next.providerSessionId &&
    row.idRegime === next.idRegime &&
    row.lastSessionActivityAt === next.lastSessionActivityAt &&
    row.config === conversations.config.mapToDriverValue(next.config)
  );
}

function observationFor(
  record: ConversationRecord,
  host: ConversationHostIdentity,
  observedAt: string
) {
  return {
    title: record.title,
    provider: record.provider,
    type: record.type,
    // The index stores config opaquely (spec §3.2); its inner shape is client business,
    // written by this client family — parseable by the versioned column on read.
    config: record.config as ConversationConfig,
    cwd: record.cwd,
    workspacePath: record.workspacePath,
    providerSessionId: record.providerSessionId,
    idRegime: record.idRegime,
    lastSessionActivityAt: isoFromMs(record.lastSessionActivityAt),
    observedStatus: 'present' as const,
    createdAt: isoFromMs(record.createdAt),
    updatedAt: isoFromMs(record.updatedAt),
    location: host.location,
    sshConnectionId: host.sshConnectionId,
    lastObservedAt: observedAt,
  };
}

function isoFromMs(ms: number): string;
function isoFromMs(ms: number | null): string | null;
function isoFromMs(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}
