import { randomUUID } from 'node:crypto';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import {
  automationRunConfigSnapshotSchema,
  type AutomationDeployment,
  type AutomationId,
} from '../../api/deployment';
import type {
  AutomationRun,
  AutomationRunError,
  AutomationRunId,
  AutomationRunStatus,
} from '../../api/run';
import type { AutomationDeploymentStore } from '../persistence/deployment-store';
import type { AutomationRunStore } from '../persistence/run-store';
import type { AutomationRunExecutor } from '../runs/executor';
import type { AutomationRunTransitions, OnRunChanged } from '../runs/transitions';
import { nextRunTimes, type AutomationRunTimes } from './cron';

const DEFAULT_TICK_INTERVAL_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_RUNS = 4;
const DEFAULT_MAX_DUE_PER_TICK = 100;

export type AutomationRunIdentity = {
  id: AutomationRunId;
  generatedName: string;
};

export type AutomationSchedulerOptions = {
  deploymentStore: AutomationDeploymentStore;
  runStore: AutomationRunStore;
  transitions: AutomationRunTransitions;
  execute: AutomationRunExecutor;
  clock?: Clock;
  logger?: Logger;
  tickIntervalMs?: number;
  maxConcurrentRuns?: number;
  onRunChanged?: OnRunChanged;
  createRunIdentity?: (deployment: AutomationDeployment) => AutomationRunIdentity;
};

type ActiveWorker = {
  automationId: AutomationId;
  abortController: AbortController;
  done: Promise<void>;
};

export class AutomationScheduler {
  private readonly deploymentStore: AutomationDeploymentStore;
  private readonly runStore: AutomationRunStore;
  private readonly transitions: AutomationRunTransitions;
  private readonly execute: AutomationRunExecutor;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly tickIntervalMs: number;
  private readonly maxConcurrentRuns: number;
  private readonly onRunChanged: OnRunChanged | undefined;
  private readonly createRunIdentity: (deployment: AutomationDeployment) => AutomationRunIdentity;

  private readonly workers = new Map<AutomationRunId, ActiveWorker>();
  /** Deployments (by id and revision) already logged as having an unusable schedule. */
  private readonly reportedSchedules = new Set<string>();

  private timer: TimerHandle | undefined;
  private started = false;

  constructor(options: AutomationSchedulerOptions) {
    this.deploymentStore = options.deploymentStore;
    this.runStore = options.runStore;
    this.transitions = options.transitions;
    this.execute = options.execute;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.maxConcurrentRuns = options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
    this.onRunChanged = options.onRunChanged;
    this.createRunIdentity = options.createRunIdentity ?? defaultRunIdentity;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    try {
      this.recoverInterruptedRuns();
      this.reconcile();
    } catch (error) {
      this.started = false;
      throw error;
    }
    this.scheduleNextTick();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.timer?.dispose();
    this.timer = undefined;

    const workers = [...this.workers.values()];
    for (const worker of workers) worker.abortController.abort();
    await Promise.allSettled(workers.map((worker) => worker.done));
  }

  reconcile(): void {
    const now = this.clock.now();
    this.reconcilePendingRuns(now);
    this.queueDueRuns(now);
    this.ensureScheduledRuns(now);
    this.drainQueue();
  }

  runNow(deployment: AutomationDeployment): AutomationRun {
    const run = this.insertRun(deployment, {
      status: 'queued',
      triggerKind: 'manual',
      scheduledAt: null,
      deadlineAt: null,
    });
    if (!run) {
      throw new Error(`Failed to insert manual automation run for ${deployment.automationId}`);
    }
    this.drainQueue();
    return this.runStore.getRun(run.id) ?? run;
  }

  cancelRun(runId: AutomationRunId): AutomationRun | null {
    const run = this.runStore.getRun(runId);
    if (!run) return null;

    const cancelled =
      run.status === 'scheduled'
        ? this.transitions.markSkipped(
            runId,
            { step: 'queue', code: 'cancelled' },
            this.clock.now()
          )
        : this.transitions.markCancelled(runId, this.clock.now());
    if (!cancelled) return run;

    this.workers.get(runId)?.abortController.abort();
    return cancelled;
  }

  /** Aborts the automation's workers, including one whose stored run can no longer be read. */
  abortAutomation(automationId: AutomationId): void {
    for (const worker of this.workers.values()) {
      if (worker.automationId === automationId) worker.abortController.abort();
    }
  }

  async idle(): Promise<void> {
    while (this.workers.size > 0) {
      await Promise.allSettled([...this.workers.values()].map((worker) => worker.done));
    }
  }

  private recoverInterruptedRuns(): void {
    const inFlight: AutomationRunStatus[] = ['provisioning_workspace', 'starting_session'];
    this.runStore.quarantineDamagedRuns(inFlight);
    const stuckRuns = this.runStore.listRunsInStatuses(inFlight);
    const now = this.clock.now();
    for (const run of stuckRuns) this.transitions.markInterrupted(run, now);
  }

  private scheduleNextTick(): void {
    this.timer?.dispose();
    this.timer = this.clock.schedule(
      this.tickIntervalMs,
      () => {
        this.timer = undefined;
        if (!this.started) return;
        try {
          this.reconcile();
        } catch (error: unknown) {
          this.logger.error('Automation scheduler tick failed', {
            error: errorMessage(error),
          });
        }
        if (this.started) this.scheduleNextTick();
      },
      { unref: true }
    );
  }

  private reconcilePendingRuns(now: number): void {
    const pending: AutomationRunStatus[] = ['scheduled', 'queued'];
    this.runStore.quarantineDamagedRuns(pending);
    for (const run of this.runStore.listRunsInStatuses(pending)) {
      const deployment = this.deploymentStore.getDeployment(run.automationId);
      if (!deployment) {
        this.skipWithoutDeployment(run, now);
        continue;
      }
      if (!deployment.enabled) {
        this.transitions.markSkipped(run.id, { step: 'queue', code: 'automation_disabled' }, now);
        continue;
      }
      if (run.status !== 'scheduled') continue;

      const scheduleChanged =
        run.configSnapshot.schedule.expr !== deployment.schedule.expr ||
        run.configSnapshot.schedule.tz !== deployment.schedule.tz;
      if (scheduleChanged) {
        this.transitions.markSkipped(run.id, { step: 'queue', code: 'redeployed' }, now);
      }
    }
  }

  private skipWithoutDeployment(run: AutomationRun, now: number): void {
    const error: AutomationRunError = this.deploymentStore.hasDeployment(run.automationId)
      ? {
          step: 'queue',
          code: 'deployment_unreadable',
          message: 'The automation settings are damaged. Save the automation again to repair them.',
        }
      : { step: 'queue', code: 'automation_deleted' };
    this.transitions.markSkipped(run.id, error, now);
  }

  private queueDueRuns(now: number): void {
    for (const due of this.runStore.listDueScheduledRuns(now, DEFAULT_MAX_DUE_PER_TICK)) {
      this.transitions.markQueued(due.id);
    }
  }

  private ensureScheduledRuns(now: number): void {
    for (const deployment of this.deploymentStore.listEnabledDeployments()) {
      this.ensureScheduledRun(deployment, now);
    }
  }

  private ensureScheduledRun(deployment: AutomationDeployment, now: number): AutomationRun | null {
    const existing = this.runStore.getScheduledRun(deployment.automationId);
    if (existing) return existing;

    const latestCronScheduledAt = this.runStore.getLatestCronScheduledAt(
      deployment.automationId,
      deployment.schedule
    );
    const times = this.runTimesFor(
      deployment,
      Math.max(now, latestCronScheduledAt ?? Number.NEGATIVE_INFINITY)
    );
    if (!times) return null;
    return this.insertRun(deployment, {
      status: 'scheduled',
      triggerKind: 'cron',
      scheduledAt: times.scheduledAt,
      deadlineAt: times.deadlineAt,
    });
  }

  /** A stored schedule that cron rejects leaves only its own automation unscheduled. */
  private runTimesFor(deployment: AutomationDeployment, from: number): AutomationRunTimes | null {
    try {
      return nextRunTimes(deployment.schedule, from);
    } catch (error: unknown) {
      const key = `${deployment.automationId}@${deployment.revision}`;
      if (!this.reportedSchedules.has(key)) {
        this.reportedSchedules.add(key);
        this.logger.error('Automation schedule cannot be evaluated', {
          automationId: deployment.automationId,
          error: errorMessage(error),
        });
      }
      return null;
    }
  }

  private insertRun(
    deployment: AutomationDeployment,
    values: Pick<AutomationRun, 'status' | 'triggerKind' | 'scheduledAt' | 'deadlineAt'>
  ): AutomationRun | null {
    const identity = this.createRunIdentity(deployment);
    const run = this.runStore.insertRun({
      ...identity,
      automationId: deployment.automationId,
      ...values,
      configSnapshot: automationRunConfigSnapshotSchema.parse(deployment),
      startedAt: null,
      finishedAt: null,
      workspace: null,
      branchName: null,
      conversationId: null,
      sessionId: null,
      error: null,
    });
    if (run) this.onRunChanged?.(run);
    return run;
  }

  private drainQueue(): void {
    for (;;) {
      const capacity = this.maxConcurrentRuns - this.workers.size;
      if (capacity <= 0) return;

      const queuedRuns = this.runStore.listQueuedRuns(capacity);
      if (queuedRuns.length === 0) return;

      let madeProgress = false;
      for (const run of queuedRuns) {
        if (this.workers.size >= this.maxConcurrentRuns) return;

        const now = this.clock.now();
        if (run.deadlineAt !== null && run.deadlineAt <= now) {
          this.transitions.markSkipped(run.id, { step: 'queue', code: 'deadline_exceeded' }, now);
          madeProgress = true;
          continue;
        }

        const deployment = this.deploymentStore.getDeployment(run.automationId);
        if (!deployment) {
          this.skipWithoutDeployment(run, now);
          madeProgress = true;
          continue;
        }
        if (!deployment.enabled) {
          this.transitions.markSkipped(run.id, { step: 'queue', code: 'automation_disabled' }, now);
          madeProgress = true;
          continue;
        }
        if (this.isAutomationActive(run.automationId)) {
          this.transitions.markSkipped(run.id, { step: 'queue', code: 'previous_running' }, now);
          madeProgress = true;
          continue;
        }

        // Resolve the settings at fire time: an edit that kept the schedule must still apply.
        const claimed = this.transitions.claimQueued(
          run.id,
          now,
          automationRunConfigSnapshotSchema.parse(deployment)
        );
        if (!claimed) continue;
        madeProgress = true;
        this.startWorker(claimed);
      }

      if (!madeProgress) return;
    }
  }

  private isAutomationActive(automationId: AutomationId): boolean {
    for (const worker of this.workers.values()) {
      if (worker.automationId === automationId) return true;
    }
    return false;
  }

  private startWorker(run: AutomationRun): void {
    const abortController = new AbortController();

    const done = Promise.resolve()
      .then(() => this.execute(run, abortController.signal))
      .catch((error: unknown) => {
        this.logger.error('Automation run executor failed', {
          automationId: run.automationId,
          runId: run.id,
          error: errorMessage(error),
        });
        try {
          this.transitions.markFailed(
            run.id,
            { step: 'run', code: 'unknown', message: errorMessage(error) },
            this.clock.now()
          );
        } catch (transitionError: unknown) {
          this.logger.error('Automation run failure transition failed', {
            automationId: run.automationId,
            runId: run.id,
            error: errorMessage(transitionError),
          });
        }
      })
      .finally(() => {
        this.workers.delete(run.id);
        if (!this.started) return;
        try {
          this.drainQueue();
        } catch (error: unknown) {
          this.logger.error('Automation scheduler queue drain failed', {
            error: errorMessage(error),
          });
        }
      })
      .catch((error: unknown) => {
        this.logger.error('Automation worker promise failed', {
          automationId: run.automationId,
          runId: run.id,
          error: errorMessage(error),
        });
      });

    this.workers.set(run.id, {
      automationId: run.automationId,
      abortController,
      done,
    });
  }
}

function defaultRunIdentity(): AutomationRunIdentity {
  const id = randomUUID();
  return { id, generatedName: `emdash-${id.slice(0, 8)}` };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
