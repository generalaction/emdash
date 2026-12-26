import { noopLogger, type Logger } from '@emdash/shared/logger';
import { and, desc, eq, gt, inArray, isNotNull, lt, lte, ne, sql } from 'drizzle-orm';
import type { StoreHandle } from '#primitives/sqlite-store/api';
import type { AutomationId, AutomationSchedule } from '../../api/deployment';
import {
  automationRunSchema,
  type AutomationRun,
  type AutomationRunId,
  type AutomationRunStatus,
} from '../../api/run';
import { parseRunPayload, serializeRunPayload } from './payload-codecs';
import { automationJournal, automationRuns } from './schema';
import type { AutomationsDb } from './store';

type RunRow = Pick<
  typeof automationRuns.$inferSelect,
  'id' | 'seq' | 'automationId' | 'status' | 'scheduledAt' | 'deadlineAt' | 'payload'
>;

const runRowColumns = {
  id: automationRuns.id,
  seq: automationRuns.seq,
  automationId: automationRuns.automationId,
  status: automationRuns.status,
  scheduledAt: automationRuns.scheduledAt,
  deadlineAt: automationRuns.deadlineAt,
  payload: automationRuns.payload,
};

/** Rows read at a time once a limited list has to look past damaged rows. */
const DAMAGED_SKIP_PAGE_SIZE = 200;

/**
 * A run row whose payload cannot be read never throws: reads skip it and log it once, and limited
 * lists look past it so it cannot hide the readable rows behind it. Reads leave the row alone;
 * `quarantineDamagedRuns` and `transitionRun` end it.
 */
export class AutomationRunStore {
  private readonly reportedDamage = new Set<AutomationRunId>();

  constructor(
    private readonly handle: StoreHandle<AutomationsDb>,
    private readonly logger: Logger = noopLogger
  ) {}

  private claimSeq(): number {
    const claimed = this.handle.db
      .update(automationJournal)
      .set({ nextSeq: sql`${automationJournal.nextSeq} + 1` })
      .where(eq(automationJournal.singleton, 1))
      .returning({ seq: sql<number>`${automationJournal.nextSeq} - 1` })
      .get();
    if (!claimed) throw new Error('Automation journal singleton is missing');
    return claimed.seq;
  }

  insertRun(run: Omit<AutomationRun, 'seq'>): AutomationRun | null {
    return this.handle.transaction(() => {
      const seq = this.claimSeq();
      const stored = automationRunSchema.parse({ ...run, seq });
      const payload = serializeRunPayload(stored);

      try {
        this.handle.db
          .insert(automationRuns)
          .values({
            id: stored.id,
            seq: stored.seq,
            automationId: stored.automationId,
            status: stored.status,
            scheduledAt: stored.scheduledAt,
            deadlineAt: stored.deadlineAt,
            payload,
          })
          .run();
      } catch (error: unknown) {
        if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
          return null;
        }
        throw error;
      }
      return stored;
    });
  }

  getRun(id: AutomationRunId): AutomationRun | null {
    const row = this.handle.db
      .select(runRowColumns)
      .from(automationRuns)
      .where(eq(automationRuns.id, id))
      .get();
    return row ? this.readRow(row) : null;
  }

  getRunForAutomation(automationId: AutomationId, id: AutomationRunId): AutomationRun | null {
    const row = this.handle.db
      .select(runRowColumns)
      .from(automationRuns)
      .where(and(eq(automationRuns.automationId, automationId), eq(automationRuns.id, id)))
      .get();
    return row ? this.readRow(row) : null;
  }

  transitionRun(
    id: AutomationRunId,
    from: AutomationRunStatus[],
    patch: Partial<Omit<AutomationRun, 'id' | 'automationId' | 'seq'>>
  ): AutomationRun | null {
    return this.handle.transaction(() => {
      const statusCondition = inArray(automationRuns.status, from);

      const row = this.handle.db
        .select(runRowColumns)
        .from(automationRuns)
        .where(and(eq(automationRuns.id, id), statusCondition))
        .get();
      if (!row) return null;
      const current = this.readRow(row);
      if (!current) {
        this.quarantine(row);
        return null;
      }

      const seq = this.claimSeq();
      const transitioned = automationRunSchema.parse({ ...current, ...patch, seq });

      const result = this.handle.db
        .update(automationRuns)
        .set({
          seq: transitioned.seq,
          status: transitioned.status,
          scheduledAt: transitioned.scheduledAt,
          deadlineAt: transitioned.deadlineAt,
          payload: serializeRunPayload(transitioned),
        })
        .where(and(eq(automationRuns.id, id), statusCondition))
        .run();

      if (changesAsNumber(result.changes) !== 1) {
        throw new Error(`Automation run ${id} changed during a serialized transition`);
      }
      return transitioned;
    });
  }

  /**
   * Ends every run in `statuses` whose payload cannot be read. Left active, such a run would hold
   * its automation's only scheduled slot, or stay queued or in flight, for good. Only the status
   * column changes: the payload is kept as it was found.
   */
  quarantineDamagedRuns(statuses: AutomationRunStatus[]): void {
    if (statuses.length === 0) return;
    this.handle.transaction(() => {
      const rows = this.handle.db
        .select(runRowColumns)
        .from(automationRuns)
        .where(inArray(automationRuns.status, statuses))
        .all();
      for (const row of rows) {
        if (!this.readRow(row)) this.quarantine(row);
      }
    });
  }

  getScheduledRun(automationId: AutomationId): AutomationRun | null {
    const row = this.handle.db
      .select(runRowColumns)
      .from(automationRuns)
      .where(
        and(eq(automationRuns.automationId, automationId), eq(automationRuns.status, 'scheduled'))
      )
      .get();
    return row ? this.readRow(row) : null;
  }

  listDueScheduledRuns(now: number, limit: number): AutomationRun[] {
    validateLimit(limit, 'Scheduled run limit');
    return this.readUpTo(limit, (pageSize, offset) =>
      this.handle.db
        .select(runRowColumns)
        .from(automationRuns)
        .where(
          and(
            eq(automationRuns.status, 'scheduled'),
            isNotNull(automationRuns.scheduledAt),
            lte(automationRuns.scheduledAt, now)
          )
        )
        .orderBy(automationRuns.scheduledAt, automationRuns.seq)
        .limit(pageSize)
        .offset(offset)
        .all()
    );
  }

  listQueuedRuns(limit: number): AutomationRun[] {
    validateLimit(limit, 'Queued run limit');
    return this.readUpTo(limit, (pageSize, offset) =>
      this.handle.db
        .select(runRowColumns)
        .from(automationRuns)
        .where(eq(automationRuns.status, 'queued'))
        .orderBy(automationRuns.seq)
        .limit(pageSize)
        .offset(offset)
        .all()
    );
  }

  listRunsInStatuses(statuses: AutomationRunStatus[]): AutomationRun[] {
    if (statuses.length === 0) return [];
    return this.handle.db
      .select(runRowColumns)
      .from(automationRuns)
      .where(inArray(automationRuns.status, statuses))
      .orderBy(automationRuns.seq)
      .all()
      .flatMap((row) => this.readRow(row) ?? []);
  }

  listChangedRuns(input: {
    sinceSeq: number;
    automationId: AutomationId;
    limit: number;
  }): AutomationRun[] {
    if (!Number.isSafeInteger(input.sinceSeq) || input.sinceSeq < 0) {
      throw new RangeError(
        `Run journal cursor must be a non-negative safe integer: ${input.sinceSeq}`
      );
    }
    validateLimit(input.limit, 'Run journal limit');
    return this.readUpTo(input.limit, (pageSize, offset) =>
      this.handle.db
        .select(runRowColumns)
        .from(automationRuns)
        .where(
          and(
            gt(automationRuns.seq, input.sinceSeq),
            eq(automationRuns.automationId, input.automationId)
          )
        )
        .orderBy(automationRuns.seq)
        .limit(pageSize)
        .offset(offset)
        .all()
    );
  }

  listRuns(input: {
    automationId: AutomationId;
    status?: AutomationRunStatus;
    before?: number;
    limit: number;
  }): AutomationRun[] {
    validateLimit(input.limit, 'Run history limit');
    if (input.before !== undefined && (!Number.isSafeInteger(input.before) || input.before <= 0)) {
      throw new RangeError(`Run history cursor must be a positive safe integer: ${input.before}`);
    }

    const conditions = [eq(automationRuns.automationId, input.automationId)];
    if (input.status !== undefined) {
      conditions.push(eq(automationRuns.status, input.status));
    } else {
      conditions.push(ne(automationRuns.status, 'scheduled'));
    }
    if (input.before !== undefined) conditions.push(lt(automationRuns.seq, input.before));

    return this.readUpTo(input.limit, (pageSize, offset) =>
      this.handle.db
        .select(runRowColumns)
        .from(automationRuns)
        .where(and(...conditions))
        .orderBy(desc(automationRuns.seq))
        .limit(pageSize)
        .offset(offset)
        .all()
    );
  }

  countRunsByStatus(automationId: AutomationId): Partial<Record<AutomationRunStatus, number>> {
    const rows = this.handle.db
      .select({ status: automationRuns.status, count: sql<number>`count(*)` })
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automationId))
      .groupBy(automationRuns.status)
      .all();
    return Object.fromEntries(rows.map(({ status, count }) => [status, Number(count)]));
  }

  getLatestRun(automationId: AutomationId): AutomationRun | null {
    return this.listRuns({ automationId, limit: 1 })[0] ?? null;
  }

  getLatestCronScheduledAt(
    automationId: AutomationId,
    schedule: AutomationSchedule
  ): number | null {
    const row = this.handle.db
      .select({ scheduledAt: automationRuns.scheduledAt })
      .from(automationRuns)
      .where(
        and(
          eq(automationRuns.automationId, automationId),
          eq(automationRuns.status, 'skipped'),
          isNotNull(automationRuns.scheduledAt),
          sql`CASE WHEN json_valid(${automationRuns.payload}) THEN json_extract(${automationRuns.payload}, '$.triggerKind') END = 'cron'`,
          sql`CASE WHEN json_valid(${automationRuns.payload}) THEN json_extract(${automationRuns.payload}, '$.error.code') END = 'cancelled'`,
          sql`CASE WHEN json_valid(${automationRuns.payload}) THEN json_extract(${automationRuns.payload}, '$.configSnapshot.schedule.expr') END = ${schedule.expr}`,
          sql`CASE WHEN json_valid(${automationRuns.payload}) THEN json_extract(${automationRuns.payload}, '$.configSnapshot.schedule.tz') END = ${schedule.tz}`
        )
      )
      .orderBy(desc(automationRuns.scheduledAt))
      .limit(1)
      .get();
    return row?.scheduledAt ?? null;
  }

  getNextScheduledRun(automationId: AutomationId): AutomationRun | null {
    const row = this.handle.db
      .select(runRowColumns)
      .from(automationRuns)
      .where(
        and(eq(automationRuns.automationId, automationId), eq(automationRuns.status, 'scheduled'))
      )
      .orderBy(automationRuns.scheduledAt, automationRuns.seq)
      .limit(1)
      .get();
    return row ? this.readRow(row) : null;
  }

  deleteRunsForAutomation(automationId: AutomationId): void {
    this.handle.transaction(() => {
      this.handle.db
        .delete(automationRuns)
        .where(eq(automationRuns.automationId, automationId))
        .run();
    });
  }

  /** The first `limit` readable runs of an ordered query, looking past damaged rows. */
  private readUpTo(
    limit: number,
    readPage: (pageSize: number, offset: number) => RunRow[]
  ): AutomationRun[] {
    const runs: AutomationRun[] = [];
    let pageSize = limit;
    let offset = 0;
    for (;;) {
      const rows = readPage(pageSize, offset);
      for (const row of rows) {
        const run = this.readRow(row);
        if (run && runs.push(run) === limit) return runs;
      }
      if (rows.length < pageSize) return runs;
      offset += rows.length;
      pageSize = Math.max(limit, DAMAGED_SKIP_PAGE_SIZE);
    }
  }

  private readRow(row: RunRow): AutomationRun | null {
    let reason: string;
    try {
      const run = parseRunPayload(row.payload);
      if (
        run.id === row.id &&
        run.seq === row.seq &&
        run.automationId === row.automationId &&
        run.status === row.status &&
        run.scheduledAt === row.scheduledAt &&
        run.deadlineAt === row.deadlineAt &&
        // A scheduled run without a time would never come due.
        (run.status !== 'scheduled' || run.scheduledAt !== null)
      ) {
        return run;
      }
      reason = 'Stored automation run does not match its columns';
    } catch (error: unknown) {
      reason = error instanceof Error ? error.message : String(error);
    }
    if (!this.reportedDamage.has(row.id)) {
      this.reportedDamage.add(row.id);
      this.logger.error('Skipping damaged automation run', {
        automationId: row.automationId,
        runId: row.id,
        status: row.status,
        error: reason,
      });
    }
    return null;
  }

  private quarantine(row: RunRow): void {
    this.handle.db
      .update(automationRuns)
      .set({ status: 'failed' })
      .where(eq(automationRuns.id, row.id))
      .run();
    this.logger.warn('Marked damaged automation run as failed', {
      automationId: row.automationId,
      runId: row.id,
      status: row.status,
    });
  }
}

function validateLimit(limit: number, label: string): void {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError(`${label} must be a positive safe integer: ${limit}`);
  }
}

function changesAsNumber(changes: number | bigint): number {
  return typeof changes === 'bigint' ? Number(changes) : changes;
}
