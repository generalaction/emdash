/**
 * Law: for every interleaving of scheduler ticks, clock jumps (sleep/resume), manual run-now,
 * workspace/session outcomes (ok, error, executor throw), cancels, enable/disable, reschedules
 * and app crash/restart, with one to three worker slots, the real AutomationScheduler +
 * AutomationRunStore + executor keep:
 *
 *   1. at most one in-flight run per automation, and at most `maxConcurrentRuns` overall;
 *   2. a run is in flight in the store exactly while the current process has a worker for it
 *      (recovery finalizes every in-flight run left by a crash; a live run is never finalized
 *      behind its worker's back; an executor failure never strands a run; a queue drain that
 *      fails after a worker finishes is caught and logged, never escapes);
 *   3. a run's status only moves forward, terminal states are final, and facts once recorded
 *      (start time, workspace, branch, conversation) are never dropped;
 *   4. every run reported through `onRunChanged` equals what the store holds, and every run store
 *      write is reported once, in write order;
 *   5. after each reconcile (including the one at start after downtime) every enabled automation
 *      has exactly one scheduled run, at the next occurrence after now and the latest recorded
 *      cron occurrence; no due occurrence is left
 *      behind; each occurrence runs at most once;
 *   6. a queued run is only left waiting while all worker slots are busy, and a run is only
 *      skipped as `previous_running` while another run of its automation is in flight.
 *
 * A small model (per automation: enabled, schedule, in-flight run, last cron occurrence started;
 * per run: status) predicts each command's own effects (settle, cancel, redeploy, crash) and admits
 * a move the scheduler makes on its own (create, queue, claim, skip) only when the model allows it
 * (due, slot free, automation idle and enabled, a later occurrence). After every command each
 * stored run's status must equal the model's.
 *
 * Guards (each fix's hunks mapped by hand onto today's runtime and reverted):
 *   - 59c117c458, drain half: a queue drain that fails after a worker finishes is caught and
 *     logged, not left to escape; its reload/bootstrap half has no counterpart today and is not
 *     tested.
 *   - 0ed9bd3370, scheduler half: manual runs get the "previous run still running" check, and runs
 *     due at start are queued with no 5 minute grace; its repo-level manual enqueue dedupe has no
 *     counterpart today and is not tested.
 *   - 0c0c3bcb19, reporting half: disabling reports every pending run it skips, and a rejected
 *     terminal write reports nothing rather than a made-up run; its move of restart recovery is
 *     behaviour-neutral and is not tested.
 *   - 5b3a560381 (#1698), startup-only recovery half: resume reconciliation never finalizes live
 *     in-flight runs; its resume hook and reentrancy flag have no counterpart today and are not
 *     tested.
 *   - 6c0ed1dacd (#1698), in-flight and mark-failed half: a running manual run counts as in flight,
 *     and a run whose dispatch throws is marked failed, not left running; its clear-on-finish and
 *     callback-reset hunks are not tested.
 */
import { err, ok } from '@emdash/shared';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import type { Clock, ScheduleOptions, TimerHandle } from '@emdash/shared/scheduling';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LOCAL_HOST_REF } from '#primitives/host/api';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
import type { AutomationDeployment } from '../../api/deployment';
import type { AutomationRun, AutomationRunStatus } from '../../api/run';
import { AutomationDeploymentStore } from '../persistence/deployment-store';
import { AutomationRunStore } from '../persistence/run-store';
import { automationDeployments, automationJournal, automationRuns } from '../persistence/schema';
import { automationsStore, type AutomationsDb } from '../persistence/store';
import type { AutomationPortError } from '../ports/port-error';
import type { AutomationSessionPort } from '../ports/session-start';
import type { AutomationWorkspacePort } from '../ports/workspace-provisioning';
import { createAutomationRunExecutor } from '../runs/executor';
import { AutomationRunTransitions } from '../runs/transitions';
import type * as CronModule from './cron';
import { nextOccurrence } from './cron';
import { AutomationScheduler } from './scheduler';

// `nextRunTimes` builds two croner instances per call and dominated the run time. It is a pure
// function of (schedule, from), so the scheduler gets the real one behind a cache.
vi.mock('./cron', async (importOriginal) => {
  const actual = await importOriginal<typeof CronModule>();
  const cache = new Map<string, ReturnType<typeof actual.nextRunTimes>>();
  return {
    ...actual,
    nextRunTimes: (...args: Parameters<typeof actual.nextRunTimes>) => {
      const [schedule, from] = args;
      const key = `${schedule.expr}@${schedule.tz}@${from}`;
      if (!cache.has(key)) cache.set(key, actual.nextRunTimes(schedule, from));
      const times = cache.get(key) ?? null;
      return times && { ...times };
    },
  };
});

const MINUTE = 60_000;
const TICK_MS = MINUTE;
// Each case draws a slot count: with one slot the two automations compete for it; with more,
// runs of the same automation can reach a free slot together.
const MAX_SLOTS = 3;
const START = Date.UTC(2026, 6, 16, 8, 59);
const AUTOMATIONS = ['auto-a', 'auto-b'] as const;
const EXPRS: Record<(typeof AUTOMATIONS)[number], readonly [string, string]> = {
  'auto-a': ['*/5 * * * *', '*/3 * * * *'],
  'auto-b': ['*/7 * * * *', '0 * * * *'],
};
const IN_FLIGHT: readonly AutomationRunStatus[] = ['provisioning_workspace', 'starting_session'];
const TERMINAL: readonly AutomationRunStatus[] = ['done', 'failed', 'skipped', 'cancelled'];
const RANK: Record<AutomationRunStatus, number> = {
  scheduled: 0,
  queued: 1,
  provisioning_workspace: 2,
  starting_session: 3,
  done: 4,
  failed: 4,
  skipped: 4,
  cancelled: 4,
};
const CANCELLED: AutomationPortError = { code: 'cancelled' };

type AutomationKey = (typeof AUTOMATIONS)[number];

/**
 * A clock whose timers belong to a process generation: `crash()` drops them all, `sleep()`
 * jumps time and then fires each overdue timer once, late — like a timer after system resume.
 */
class ProcessClock implements Clock {
  private current = START;
  private nextId = 1;
  generation = 0;
  private readonly timers = new Map<
    number,
    { deadline: number; callback: () => void; generation: number }
  >();

  now(): number {
    return this.current;
  }

  schedule(delayMs: number, callback: () => void, _options?: ScheduleOptions): TimerHandle {
    const id = this.nextId++;
    this.timers.set(id, {
      deadline: this.current + Math.max(0, delayMs),
      callback,
      generation: this.generation,
    });
    const timers = this.timers;
    return {
      get active() {
        return timers.has(id);
      },
      dispose: () => {
        timers.delete(id);
      },
    };
  }

  sleep(): Promise<void> {
    throw new Error('not used by the scheduler');
  }

  /** Advances to the next timer and fires it. */
  tick(): void {
    const next = this.earliest();
    if (!next) return;
    this.current = Math.max(this.current, next[1].deadline);
    this.timers.delete(next[0]);
    next[1].callback();
  }

  /** Jumps time forward, then fires every overdue timer once. */
  jump(ms: number): void {
    this.current += ms;
    for (const [id, timer] of [...this.timers]) {
      if (timer.deadline > this.current || !this.timers.has(id)) continue;
      this.timers.delete(id);
      timer.callback();
    }
  }

  crash(): void {
    this.timers.clear();
    this.generation += 1;
  }

  private earliest() {
    let best: [number, { deadline: number; callback: () => void; generation: number }] | undefined;
    for (const entry of this.timers) {
      if (!best || entry[1].deadline < best[1].deadline) best = entry;
    }
    return best;
  }
}

type Outcome = 'ok' | 'fail' | 'throw';
type PendingCall = {
  kind: 'provision' | 'session';
  runId: string;
  generation: number;
  settle: (outcome: Outcome) => void;
};

function deploymentFor(
  automationId: AutomationKey,
  enabled: boolean,
  exprIndex: number,
  revision: number
): AutomationDeployment {
  return {
    automationId,
    enabled,
    name: automationId,
    schedule: { expr: EXPRS[automationId][exprIndex], tz: 'UTC' },
    agent: {
      type: 'acp',
      start: { providerId: 'claude', initialQueue: [{ text: 'Review open PRs' }] },
    },
    workspace: {
      kind: 'worktree',
      repository: { host: LOCAL_HOST_REF, path: { root: { kind: 'posix' }, segments: ['repo'] } },
      worktreePoolPath: { root: { kind: 'posix' }, segments: ['worktrees', 'repo-12345678'] },
      baseRemote: 'origin',
      preservePatterns: [],
      git: {
        kind: 'create-branch',
        fromBranch: { type: 'local', branch: 'main' },
        pushRemote: null,
      },
    },
    revision,
  };
}

class World {
  readonly clock = new ProcessClock();
  readonly deploymentStore: AutomationDeploymentStore;
  readonly runStore: AutomationRunStore;
  readonly pending: PendingCall[] = [];
  private callsStarted = 0;
  readonly violations: string[] = [];
  private readonly seen = new Map<string, AutomationRun>();
  /** Every successful run store write, as `id@seq`, in order. */
  private readonly written: string[] = [];
  /** Every run reported through `onRunChanged`, as `id@seq`, in order. */
  private readonly reported: string[] = [];
  private identity = 0;
  /** When set, the next `listQueuedRuns` throws (a failing queue drain). */
  drainFaultArmed = false;
  drainFaultsFired = 0;
  drainFailuresLogged = 0;
  /** A drain failed, so queued runs may wait for a free slot until the next drain. */
  drainStale = false;
  scheduler!: AutomationScheduler;

  constructor(
    readonly handle: TempStoreHandle<AutomationsDb>,
    readonly maxConcurrent: number
  ) {
    // One database per test file; each run starts from empty tables and a fresh journal.
    handle.db.delete(automationRuns).run();
    handle.db.delete(automationDeployments).run();
    handle.db.update(automationJournal).set({ nextSeq: 1 }).run();
    this.deploymentStore = new AutomationDeploymentStore(handle);
    this.runStore = new AutomationRunStore(handle);
    const listQueuedRuns = this.runStore.listQueuedRuns.bind(this.runStore);
    this.runStore.listQueuedRuns = (limit) => {
      if (this.drainFaultArmed) {
        this.drainFaultArmed = false;
        this.drainFaultsFired += 1;
        throw new Error('database is locked');
      }
      return listQueuedRuns(limit);
    };
    const insertRun = this.runStore.insertRun.bind(this.runStore);
    this.runStore.insertRun = (run) => {
      const stored = insertRun(run);
      if (stored) this.written.push(`${stored.id}@${stored.seq}`);
      return stored;
    };
    const transitionRun = this.runStore.transitionRun.bind(this.runStore);
    this.runStore.transitionRun = (id, from, patch) => {
      const stored = transitionRun(id, from, patch);
      if (stored) this.written.push(`${stored.id}@${stored.seq}`);
      return stored;
    };
    for (const id of AUTOMATIONS) {
      this.deploymentStore.upsertDeployment(deploymentFor(id, true, 0, 1), START);
    }
  }

  /** Wires a fresh process (transitions, executor, scheduler) onto the same database. */
  boot(): void {
    const generation = this.clock.generation;
    const onRunChanged = (run: AutomationRun) => this.onRunChanged(run);
    const transitions = new AutomationRunTransitions({ runStore: this.runStore, onRunChanged });
    const workspacePort: AutomationWorkspacePort = {
      provision: (input) =>
        this.call('provision', input.runId, generation, input.signal, () => ({
          workspace: {
            host: LOCAL_HOST_REF,
            path: { root: { kind: 'posix' as const }, segments: ['wt', input.runId] },
          },
          branchName: `branch-${input.runId}`,
        })),
    };
    const sessionPort: AutomationSessionPort = {
      start: (input) => {
        const runId = input.cwd.path.segments[1] ?? 'unknown';
        return this.call('session', runId, generation, input.signal, () => ({
          sessionId: `session-${runId}`,
        }));
      },
    };
    const logger: Logger = {
      ...noopLogger,
      error: (message) => {
        if (message === 'Automation scheduler queue drain failed') this.drainFailuresLogged += 1;
      },
    };
    this.scheduler = new AutomationScheduler({
      logger,
      deploymentStore: this.deploymentStore,
      runStore: this.runStore,
      transitions,
      execute: createAutomationRunExecutor({
        transitions,
        workspacePort,
        sessionPort,
        createConversationId: () => `conversation-${(this.identity += 1)}`,
      }),
      clock: this.clock,
      tickIntervalMs: TICK_MS,
      maxConcurrentRuns: this.maxConcurrent,
      onRunChanged,
      createRunIdentity: () => {
        this.identity += 1;
        return { id: `run-${this.identity}`, generatedName: `automation-${this.identity}` };
      },
    });
    this.scheduler.start();
  }

  /**
   * Simulates a process crash: timers and in-flight port calls of the old process vanish, the
   * app stays closed for `downtimeMs`, then a new process starts.
   */
  crashAndRestart(downtimeMs: number): void {
    this.clock.crash();
    this.clock.jump(downtimeMs);
    this.pending.length = 0;
    this.boot();
  }

  private call<T>(
    kind: PendingCall['kind'],
    runId: string,
    generation: number,
    signal: AbortSignal,
    success: () => T
  ): Promise<ReturnType<typeof ok<T>> | ReturnType<typeof err<AutomationPortError>>> {
    return new Promise((resolve, reject) => {
      const entry: PendingCall = {
        kind,
        runId,
        generation,
        settle: (outcome) => {
          const index = this.pending.indexOf(entry);
          if (index >= 0) this.pending.splice(index, 1);
          if (outcome === 'ok') resolve(ok(success()));
          else if (outcome === 'fail') resolve(err({ code: `${kind}_failed` }));
          else reject(new Error(`${kind} port crashed`));
        },
      };
      if (signal.aborted) {
        resolve(err(CANCELLED));
        return;
      }
      signal.addEventListener('abort', () => {
        const index = this.pending.indexOf(entry);
        if (index >= 0) this.pending.splice(index, 1);
        resolve(err(CANCELLED));
      });
      this.pending.push(entry);
      this.callsStarted += 1;
    });
  }

  /** Changes whenever a run is reported or a worker call starts or settles. */
  signature(): string {
    return `${this.reported.length}|${this.pending.length}|${this.callsStarted}`;
  }

  private onRunChanged(run: AutomationRun): void {
    this.reported.push(`${run.id}@${run.seq}`);
    const stored = this.runStore.getRun(run.id);
    // JSON equality: an absent optional field and `undefined` mean the same thing.
    if (JSON.stringify(run) !== JSON.stringify(stored)) {
      this.violations.push(
        `onRunChanged(${run.id}) reported ${JSON.stringify({ status: run.status, seq: run.seq })} ` +
          `but the store holds ${JSON.stringify({ status: stored?.status, seq: stored?.seq })}`
      );
    }
    if (run.status === 'skipped' && run.error?.code === 'previous_running') {
      const others = this.runStore
        .listRunsInStatuses([...IN_FLIGHT])
        .filter((other) => other.automationId === run.automationId && other.id !== run.id);
      if (others.length === 0) {
        this.violations.push(`${run.id} skipped as previous_running with no run in flight`);
      }
    }
    if (run.status === 'skipped' && run.error?.code === 'deadline_exceeded') {
      if (run.deadlineAt === null || run.deadlineAt > this.clock.now()) {
        this.violations.push(`${run.id} skipped as deadline_exceeded before its deadline`);
      }
    }
  }

  /** Every stored run, read raw (the store's own reads are exercised by the scheduler). */
  allRuns(): AutomationRun[] {
    return this.handle.db
      .select({ payload: automationRuns.payload })
      .from(automationRuns)
      .orderBy(automationRuns.seq)
      .all()
      .map(({ payload }) => JSON.parse(payload) as AutomationRun);
  }

  /**
   * Checks every invariant of the law against the store. Per-run checks compare cheaply first
   * and only call `expect` (for its message) on a mismatch.
   */
  check(model: Model, runs: AutomationRun[]): void {
    if (this.violations.length > 0) throw new Error(this.violations.join('\n'));
    expect(
      this.drainFailuresLogged,
      'queue drain failures after a worker finished were caught and logged'
    ).toBe(this.drainFaultsFired);
    const now = this.clock.now();

    // 4. Every stored change was reported, once and in order.
    if (this.reported.join() !== this.written.join()) {
      expect(this.reported, 'runs reported vs run store writes').toEqual(this.written);
    }

    // 1. Concurrency.
    const inFlight = runs.filter((run) => IN_FLIGHT.includes(run.status));
    for (const id of AUTOMATIONS) {
      const mine = inFlight.filter((run) => run.automationId === id).map((run) => run.id);
      expect(mine.length, `in-flight runs of ${id}: ${mine.join(', ')}`).toBeLessThanOrEqual(1);
    }

    // 2. In flight in the store <=> a live worker of the current process holds it.
    const working = new Set(
      this.pending.filter((call) => call.generation === this.clock.generation).map((c) => c.runId)
    );
    expect(inFlight.map((run) => run.id).sort(), 'in-flight runs vs live worker calls').toEqual(
      [...working].sort()
    );
    expect(inFlight.length, 'in-flight runs overall').toBeLessThanOrEqual(this.maxConcurrent);

    // 3. Forward-only status and durable facts.
    for (const run of runs) {
      const before = this.seen.get(run.id);
      if (before && before.seq !== run.seq) {
        if (TERMINAL.includes(before.status) && run.status !== before.status) {
          expect(run.status, `${run.id} left terminal ${before.status}`).toBe(before.status);
        }
        if (RANK[run.status] < RANK[before.status]) {
          expect(
            RANK[run.status],
            `${run.id} moved ${before.status} -> ${run.status}`
          ).toBeGreaterThanOrEqual(RANK[before.status]);
        }
        for (const key of ['startedAt', 'workspace', 'branchName', 'conversationId'] as const) {
          if (before[key] !== null && JSON.stringify(run[key]) !== JSON.stringify(before[key])) {
            expect(run[key], `${run.id}.${key} after ${run.status}`).toEqual(before[key]);
          }
        }
      }
      this.seen.set(run.id, run);
    }

    // 5. Schedule coverage after reconcile (time only moves through reconciling ticks).
    for (const id of AUTOMATIONS) {
      const scheduled = runs.filter((run) => run.automationId === id && run.status === 'scheduled');
      const automation = model.automations[id];
      if (!automation.enabled) {
        expect(scheduled, `scheduled runs of disabled ${id}`).toEqual([]);
        continue;
      }
      const latestCronScheduledAt = runs.reduce<number | null>((latest, run) => {
        if (
          run.automationId !== id ||
          run.status === 'scheduled' ||
          run.triggerKind !== 'cron' ||
          run.scheduledAt === null
        ) {
          return latest;
        }
        return latest === null ? run.scheduledAt : Math.max(latest, run.scheduledAt);
      }, null);
      const expected = expectedNext(
        EXPRS[id][automation.exprIndex],
        Math.max(now, latestCronScheduledAt ?? Number.NEGATIVE_INFINITY)
      );
      expect(
        scheduled.map((run) => run.scheduledAt),
        `scheduled runs of ${id} at ${new Date(now).toISOString()}`
      ).toEqual([expected]);
    }
    for (const id of AUTOMATIONS) {
      const occurrences = runs
        .filter(
          (run) => run.automationId === id && run.triggerKind === 'cron' && run.startedAt !== null
        )
        .map((run) => run.scheduledAt);
      expect(new Set(occurrences).size, `cron occurrences of ${id} run at most once`).toBe(
        occurrences.length
      );
    }

    // 6. No queued run waits while a worker slot is free (unless the last drain failed).
    const queued = runs.filter((run) => run.status === 'queued');
    if (queued.length > 0 && !this.drainStale) {
      expect(inFlight.length, `queued ${queued.map((run) => run.id)} with a free slot`).toBe(
        this.maxConcurrent
      );
    }
  }
}

const occurrenceCache = new Map<string, number | null>();
/** `nextOccurrence` builds a croner instance per call; memoize it for the checks. */
function expectedNext(expr: string, after: number): number | null {
  const key = `${expr}@${after}`;
  let next = occurrenceCache.get(key);
  if (next === undefined) {
    next = nextOccurrence({ expr, tz: 'UTC' }, after);
    occurrenceCache.set(key, next);
  }
  return next;
}

/** The world the current run drives; `settle` watches it. */
let activeWorld: World | undefined;

async function settle(): Promise<void> {
  // Let worker promise chains run to completion (no timers are involved): take macrotask rounds
  // until two in a row change nothing (no run reported, no worker call started or settled).
  // A run that never settles fails loudly instead of being cut short.
  let quiet = 0;
  let before = activeWorld?.signature();
  for (let round = 0; quiet < 2; round += 1) {
    if (round > 10_000) throw new Error('the scheduler never settled');
    await new Promise<void>((resolve) => setImmediate(resolve));
    const after = activeWorld?.signature();
    quiet = after === before ? quiet + 1 : 0;
    before = after;
  }
}

type ModelRun = {
  automationId: AutomationKey;
  triggerKind: 'cron' | 'manual';
  status: AutomationRunStatus;
  scheduledAt: number | null;
  deadlineAt: number | null;
};
type ModelAutomation = {
  enabled: boolean;
  exprIndex: 0 | 1;
  revision: number;
  /** The run holding this automation's worker, if any. */
  inFlight: string | null;
  /** The scheduled time of the last cron run that started. */
  lastOccurrence: number | null;
};
type Model = {
  maxConcurrent: number;
  automations: Record<AutomationKey, ModelAutomation>;
  runs: Map<string, ModelRun>;
};

function initialModel(maxConcurrent: number): Model {
  const automation = (): ModelAutomation => ({
    enabled: true,
    exprIndex: 0,
    revision: 1,
    inFlight: null,
    lastOccurrence: null,
  });
  return {
    maxConcurrent,
    automations: { 'auto-a': automation(), 'auto-b': automation() },
    runs: new Map(),
  };
}

const OPEN: readonly AutomationRunStatus[] = ['scheduled', 'queued'];

function inFlightIds(model: Model): string[] {
  return AUTOMATIONS.flatMap((id) => model.automations[id].inFlight ?? []).sort();
}

/** Applies a predicted move of a run to the model; leaving flight frees its automation. */
function moveRun(model: Model, runId: string, status: AutomationRunStatus): void {
  const run = model.runs.get(runId);
  if (!run) throw new Error(`model has no run ${runId}`);
  run.status = status;
  const automation = model.automations[run.automationId];
  if (automation.inFlight === runId && !IN_FLIGHT.includes(status)) automation.inFlight = null;
}

/**
 * Reads the store once, admits the moves the scheduler made on its own when the model allows
 * them, requires every other run to match the model exactly, then checks the invariants.
 */
function observe(model: Model, w: World, manualFor: AutomationKey | null = null): void {
  const runs = w.allRuns();
  const now = w.clock.now();
  const problems: string[] = [];
  const stored = new Map(runs.map((run) => [run.id, run]));

  // New runs: cron runs only for enabled automations at a future time; a manual run only from
  // the run-now that asked for it.
  let manualCreated = 0;
  for (const run of runs) {
    if (model.runs.has(run.id)) continue;
    const id = run.automationId as AutomationKey;
    if (run.triggerKind === 'manual') {
      manualCreated += 1;
      if (id !== manualFor) problems.push(`manual run ${run.id} of ${id} nobody asked for`);
    } else if (
      !model.automations[id].enabled ||
      run.scheduledAt === null ||
      run.scheduledAt <= now
    ) {
      problems.push(
        `cron run ${run.id} of ${id} created at ${run.scheduledAt} (enabled: ${model.automations[id].enabled})`
      );
    }
    model.runs.set(run.id, {
      automationId: id,
      triggerKind: run.triggerKind,
      status: run.triggerKind === 'manual' ? 'queued' : 'scheduled',
      scheduledAt: run.scheduledAt,
      deadlineAt: run.deadlineAt,
    });
  }
  if (manualFor !== null && manualCreated !== 1) {
    problems.push(`run-now of ${manualFor} created ${manualCreated} manual runs`);
  }

  const due = (run: ModelRun) => run.status !== 'scheduled' || (run.scheduledAt ?? now) <= now;

  // Claims first: a skip as previous_running in the same command may rely on them.
  for (const [runId, run] of model.runs) {
    const actual = stored.get(runId);
    if (!actual || !OPEN.includes(run.status) || !IN_FLIGHT.includes(actual.status)) continue;
    const automation = model.automations[run.automationId];
    if (actual.status !== 'provisioning_workspace') {
      problems.push(`${runId} went ${run.status} -> ${actual.status} without a worker step`);
    } else if (!due(run)) {
      problems.push(`${runId} started before its occurrence ${run.scheduledAt}`);
    } else if (!automation.enabled) {
      problems.push(`${runId} started while ${run.automationId} is disabled`);
    } else if (automation.inFlight !== null) {
      problems.push(`${runId} started while ${automation.inFlight} of ${run.automationId} runs`);
    } else if (inFlightIds(model).length >= model.maxConcurrent) {
      problems.push(`${runId} started with every worker slot taken`);
    } else if (
      run.triggerKind === 'cron' &&
      automation.lastOccurrence !== null &&
      (run.scheduledAt ?? 0) <= automation.lastOccurrence
    ) {
      problems.push(
        `${runId} started occurrence ${run.scheduledAt} after ${automation.lastOccurrence}`
      );
    }
    run.status = 'provisioning_workspace';
    automation.inFlight = runId;
    if (run.triggerKind === 'cron') automation.lastOccurrence = run.scheduledAt;
  }

  for (const [runId, run] of model.runs) {
    const actual = stored.get(runId);
    if (!actual) {
      problems.push(`${runId} vanished from the store`);
      continue;
    }
    if (actual.status === run.status) continue;
    const automation = model.automations[run.automationId];
    const code = actual.error?.code;
    const admitted =
      OPEN.includes(run.status) &&
      due(run) &&
      ((actual.status === 'queued' && run.status === 'scheduled') ||
        (actual.status === 'skipped' &&
          ((code === 'previous_running' && automation.inFlight !== null) ||
            (code === 'deadline_exceeded' && run.deadlineAt !== null && run.deadlineAt <= now))));
    if (admitted) run.status = actual.status;
    else
      problems.push(
        `${runId}: model ${run.status}, store ${actual.status} (${code ?? 'no error'})`
      );
  }
  if (problems.length > 0) throw new Error(problems.join('\n'));
  w.check(model, runs);
}

type Cmd = fc.AsyncCommand<Model, World>;

const automationArb = fc.constantFrom(...AUTOMATIONS);

class TickCmd implements Cmd {
  check = () => true;
  async run(m: Model, w: World) {
    // The only timer is the scheduler tick, which reconciles and drains.
    w.drainStale = false;
    w.clock.tick();
    await settle();
    observe(m, w);
  }
  toString = () => 'Tick';
}

class SleepCmd implements Cmd {
  constructor(readonly ms: number) {}
  check = () => true;
  async run(m: Model, w: World) {
    w.drainStale = false;
    w.clock.jump(this.ms);
    await settle();
    observe(m, w);
  }
  toString = () => `Sleep(${this.ms / MINUTE}m)`;
}

class RunNowCmd implements Cmd {
  constructor(readonly id: AutomationKey) {}
  check = (m: Readonly<Model>) => m.automations[this.id].enabled;
  async run(m: Model, w: World) {
    const deployment = w.deploymentStore.getDeployment(this.id);
    expect(deployment?.enabled, `${this.id} enabled in the deployment store`).toBe(true);
    w.drainStale = false;
    const run = w.scheduler.runNow(deployment as AutomationDeployment);
    expect(run).toEqual(w.runStore.getRun(run.id));
    await settle();
    observe(m, w, this.id);
  }
  toString = () => `RunNow(${this.id})`;
}

class SettleCmd implements Cmd {
  constructor(
    readonly pick: number,
    readonly outcome: Outcome,
    readonly drainFault: boolean
  ) {}
  check = (m: Readonly<Model>) => inFlightIds(m).length > 0;
  async run(m: Model, w: World) {
    const live = inFlightIds(m);
    const runId = live[this.pick % live.length];
    const status = m.runs.get(runId)?.status;
    const kind = status === 'provisioning_workspace' ? 'provision' : 'session';
    const call = w.pending.find(
      (entry) => entry.runId === runId && entry.generation === w.clock.generation
    );
    expect(call?.kind, `live ${kind} call for ${runId} (${status})`).toBe(kind);
    // A fault makes the queue drain that follows a finished worker fail.
    w.drainFaultArmed = this.drainFault;
    const fired = w.drainFaultsFired;
    call?.settle(this.outcome);
    if (this.outcome !== 'ok') moveRun(m, runId, 'failed');
    else moveRun(m, runId, kind === 'provision' ? 'starting_session' : 'done');
    await settle();
    w.drainFaultArmed = false;
    if (w.drainFaultsFired > fired) w.drainStale = true;
    observe(m, w);
  }
  toString = () =>
    `Settle(#${this.pick}, ${this.outcome}${this.drainFault ? ', drain fails' : ''})`;
}

/** Runs a cancel can pick: every run that is not waiting for its occurrence, by id. */
function cancelCandidates(m: Readonly<Model>): string[] {
  return [...m.runs]
    .filter(([, run]) => run.status !== 'scheduled')
    .map(([id]) => id)
    .sort((a, b) => a.localeCompare(b));
}

class CancelCmd implements Cmd {
  constructor(readonly pick: number) {}
  check = (m: Readonly<Model>) => cancelCandidates(m).length > 0;
  async run(m: Model, w: World) {
    const candidates = cancelCandidates(m);
    const runId = candidates[this.pick % candidates.length];
    const status = m.runs.get(runId)?.status ?? 'done';
    w.scheduler.cancelRun(runId);
    if (!TERMINAL.includes(status)) moveRun(m, runId, 'cancelled');
    await settle();
    observe(m, w);
  }
  toString = () => `Cancel(#${this.pick})`;
}

class ToggleCmd implements Cmd {
  constructor(
    readonly id: AutomationKey,
    readonly change: 'enabled' | 'schedule'
  ) {}
  check = () => true;
  async run(m: Model, w: World) {
    const automation = m.automations[this.id];
    const wasEnabled = automation.enabled;
    if (this.change === 'enabled') automation.enabled = !automation.enabled;
    else automation.exprIndex = automation.exprIndex === 0 ? 1 : 0;
    automation.revision += 1;
    w.deploymentStore.upsertDeployment(
      deploymentFor(this.id, automation.enabled, automation.exprIndex, automation.revision),
      w.clock.now()
    );
    // AutomationsRuntime.deploy reconciles right after storing a deployment.
    w.drainStale = false;
    w.scheduler.reconcile();
    // Disabling skips every waiting run; a new schedule skips the waiting occurrence.
    for (const [runId, run] of m.runs) {
      if (run.automationId !== this.id) continue;
      if (wasEnabled && !automation.enabled && OPEN.includes(run.status)) {
        moveRun(m, runId, 'skipped');
      } else if (this.change === 'schedule' && run.status === 'scheduled') {
        moveRun(m, runId, 'skipped');
      }
    }
    await settle();
    observe(m, w);
  }
  toString = () => `Redeploy(${this.id}, ${this.change})`;
}

class RestartCmd implements Cmd {
  constructor(readonly downtimeMs: number) {}
  check = () => true;
  async run(m: Model, w: World) {
    w.drainStale = false;
    w.crashAndRestart(this.downtimeMs);
    // Recovery at start fails every run that was in flight when the process died.
    for (const runId of inFlightIds(m)) moveRun(m, runId, 'failed');
    await settle();
    observe(m, w);
  }
  toString = () => `CrashAndRestart(down ${this.downtimeMs / MINUTE}m)`;
}

const settleArb = fc
  .tuple(fc.nat(7), fc.constantFrom<Outcome>('ok', 'ok', 'ok', 'ok', 'fail', 'throw'), fc.boolean())
  .map(([pick, outcome, drainFault]) => new SettleCmd(pick, outcome, drainFault));

const commands = [
  fc.constant(new TickCmd()),
  fc.constantFrom(3, 20, 125, 24 * 60).map((minutes) => new SleepCmd(minutes * MINUTE)),
  automationArb.map((id) => new RunNowCmd(id)),
  // Worker outcomes are weighted up so runs actually progress past provisioning.
  settleArb,
  settleArb,
  settleArb,
  fc.nat(7).map((pick) => new CancelCmd(pick)),
  fc
    .tuple(automationArb, fc.constantFrom('enabled' as const, 'schedule' as const))
    .map(([id, change]) => new ToggleCmd(id, change)),
  // Downtime below and above the old 5 minute catch-up grace.
  fc.constantFrom(0, 2, 4, 90).map((minutes) => new RestartCmd(minutes * MINUTE)),
];

const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('AutomationScheduler (property)', () => {
  let handle: TempStoreHandle<AutomationsDb>;
  beforeAll(async () => {
    handle = await automationsStore.openTemp();
    // Durability is irrelevant here and fsyncs dominate the run time.
    handle.connection.exec('PRAGMA synchronous = OFF');
  });
  afterAll(() => handle.close());

  it(
    'runs every due occurrence at most once, one run per automation, and recovers runs',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: MAX_SLOTS }),
          fc.commands(commands, { maxCommands: 20 }),
          async (slots, cmds) => {
            const world = new World(handle, slots);
            activeWorld = world;
            const model = initialModel(slots);
            try {
              world.boot();
              await settle();
              observe(model, world);
              await fc.asyncModelRun(() => ({ model, real: world }), cmds);
            } finally {
              await world.scheduler.stop();
              world.clock.crash();
            }
          }
        ),
        {
          interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8),
          markInterruptAsFailure: true,
        }
      );
    },
    TIMEOUT_MS
  );
});
