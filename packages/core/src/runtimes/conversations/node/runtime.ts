import { err, ok, type Result } from '@emdash/shared';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import { type LeasedLiveModelProvider } from '@emdash/wire/rpc';
import { cell, expose, type Cell } from '@emdash/wire/state';
import type { StoreHandle } from '#primitives/sqlite-store/api';
import type { AttachmentStore } from '#services/attachments/node/attachment-store';
import { OwnedAttachments } from '#services/attachments/node/owned-attachments';
import { conversationsContract } from '../api/contract';
import type {
  ConversationMutationError,
  CreateConversationError,
  DeleteConversationError,
} from '../api/errors';
import type {
  ConversationRecord,
  ConversationRecords,
  CreateConversationInput,
  DeleteConversationInput,
  PatchConversationConfigInput,
  PatchConversationConfigResult,
  RenameConversationInput,
  ReportProviderSessionIdInput,
  ReportSessionActivityInput,
  ReportSessionEndedInput,
  ReportSessionStartedInput,
} from '../api/schemas';
import { ConversationRecordStore } from './persistence/record-store';
import type { ConversationsDb } from './persistence/store';

export type ConversationsRuntimeOptions = {
  handle: StoreHandle<ConversationsDb>;
  attachments: AttachmentStore;
  clock?: Clock;
  logger?: Logger;
};

const IMMUTABLE_CREATE_FIELDS = [
  'provider',
  'type',
  'cwd',
  'workspacePath',
  'idRegime',
  'createdAt',
] as const;

/**
 * The sole writer of the conversation index (spec §3.3, conv.sole-writer): clients mutate
 * only through the wire verbs below; session runtimes report lifecycle facts through the
 * report surface (ticket 12). Nothing else touches the storage.
 */
export class ConversationsRuntime {
  readonly attachments: OwnedAttachments;
  private readonly store: ConversationRecordStore;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly recordsCell: Cell<ConversationRecords>;
  readonly recordsHost: LeasedLiveModelProvider<typeof conversationsContract.records>;

  constructor(options: ConversationsRuntimeOptions) {
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    this.store = new ConversationRecordStore(options.handle);
    this.attachments = new OwnedAttachments({
      kind: 'conversation',
      store: options.attachments,
      exists: (id) => Boolean(this.store.get(id)),
      logger: this.logger,
    });

    const initial: ConversationRecords = {};
    for (const record of this.store.list()) {
      initial[record.conversationId] = record;
    }
    this.recordsCell = cell<ConversationRecords>(initial, { name: 'conversation-records' });
    this.recordsHost = expose(conversationsContract.records, {
      list: () => this.recordsCell,
    });
  }

  dispose(): void {
    this.recordsHost.dispose();
  }

  create(input: CreateConversationInput): Result<ConversationRecord, CreateConversationError> {
    const existing = this.store.get(input.conversationId)?.record;
    if (existing) {
      const mismatched = IMMUTABLE_CREATE_FIELDS.filter(
        (field) => existing[field] !== input[field]
      );
      if (mismatched.length > 0) {
        return err({
          type: 'immutable-field-mismatch',
          conversationId: input.conversationId,
          fields: [...mismatched],
          message: `Conversation '${input.conversationId}' already exists with different immutable fields: ${mismatched.join(', ')}`,
        });
      }
      // Idempotent replay: same id, identical immutable fields — no-op success (spec §4.2).
      return ok(existing);
    }

    const record: ConversationRecord = {
      conversationId: input.conversationId,
      provider: input.provider,
      type: input.type,
      cwd: input.cwd,
      workspacePath: input.workspacePath,
      idRegime: input.idRegime,
      createdAt: input.createdAt,
      title: input.title,
      config: input.config,
      providerSessionId: null,
      providerSessionIdObservedAt: null,
      lastSessionActivityAt: null,
      lastSpawnedAt: null,
      lastResumeOutcome: 'never-resumed',
      updatedAt: this.clock.now(),
    };
    this.store.insert(record);
    this.publish(record);
    return ok(record);
  }

  rename(input: RenameConversationInput): Result<ConversationRecord, ConversationMutationError> {
    return this.mutate(
      input.conversationId,
      (record) => ({ ...record, title: input.title }),
      input.source ?? 'legacy'
    );
  }

  patchConfig(
    input: PatchConversationConfigInput
  ): Result<PatchConversationConfigResult, ConversationMutationError> {
    const skippedKeys: string[] = [];
    const result = this.mutate(input.conversationId, (record) => {
      const config = { ...record.config, ...input.patch };
      if (input.mapPatch) {
        const { field, entries, expected } = input.mapPatch;
        const existing = config[field];
        const map: Record<string, unknown> =
          existing && typeof existing === 'object' && !Array.isArray(existing)
            ? { ...existing }
            : {};
        for (const [key, value] of Object.entries(entries)) {
          if (expected && map[key] !== expected[key]) {
            skippedKeys.push(key);
            continue;
          }
          if (value === null) delete map[key];
          else map[key] = value;
        }
        config[field] = map;
      }
      return { ...record, config };
    });
    return result.success ? ok({ record: result.data, skippedKeys }) : result;
  }

  async delete(input: DeleteConversationInput): Promise<Result<void, DeleteConversationError>> {
    await this.attachments.deleteOwner(input.conversationId, () => {
      if (this.store.delete(input.conversationId)) {
        this.recordsCell.update((previous) => {
          const next = { ...previous };
          delete next[input.conversationId];
          return next;
        });
      }
    });
    return ok(undefined);
  }

  reportSessionStarted(input: ReportSessionStartedInput): Result<void, ConversationMutationError> {
    const now = this.clock.now();
    return dropData(
      this.mutate(input.conversationId, (record) => ({
        ...record,
        lastSpawnedAt: now,
        ...(input.providerSessionId === null
          ? {}
          : { providerSessionId: input.providerSessionId, providerSessionIdObservedAt: now }),
        ...(input.resumeOutcome === null ? {} : { lastResumeOutcome: input.resumeOutcome }),
      }))
    );
  }

  reportProviderSessionId(
    input: ReportProviderSessionIdInput
  ): Result<void, ConversationMutationError> {
    const now = this.clock.now();
    return dropData(
      this.mutate(input.conversationId, (record) => ({
        ...record,
        providerSessionId: input.providerSessionId,
        providerSessionIdObservedAt: now,
      }))
    );
  }

  reportSessionActivity(
    input: ReportSessionActivityInput
  ): Result<void, ConversationMutationError> {
    const now = this.clock.now();
    return dropData(
      this.mutate(input.conversationId, (record) => ({ ...record, lastSessionActivityAt: now }))
    );
  }

  reportSessionEnded(input: ReportSessionEndedInput): Result<void, ConversationMutationError> {
    const now = this.clock.now();
    return dropData(
      this.mutate(input.conversationId, (record) => ({ ...record, lastSessionActivityAt: now }))
    );
  }

  private mutate(
    id: string,
    change: (record: ConversationRecord) => ConversationRecord,
    titleSource?: RenameConversationInput['source'] | 'legacy'
  ): Result<ConversationRecord, ConversationMutationError> {
    const existing = this.store.get(id);
    if (!existing) {
      return err({
        type: 'conversation-not-found',
        conversationId: id,
        message: `Conversation '${id}' does not exist in the index`,
      });
    }
    // This worker is the sole writer. Keep the check and the single row write synchronous.
    const { record, manualTitle } = existing;
    if (titleSource === 'provider' && manualTitle) return ok(record);
    const updated = { ...change(record), updatedAt: this.clock.now() };
    this.store.update(
      updated,
      titleSource === undefined ? manualTitle : record.type === 'acp' && titleSource === 'manual'
    );
    this.publish(updated);
    return ok(updated);
  }

  private publish(record: ConversationRecord): void {
    this.recordsCell.update((previous) => ({ ...previous, [record.conversationId]: record }));
  }
}

function dropData<E>(result: Result<unknown, E>): Result<void, E> {
  return result.success ? ok(undefined) : result;
}
