import { createEmitter, type Unsubscribe } from '@emdash/shared';
import { type Run, type Scope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import {
  monotonicClock,
  retrySchedule,
  runWithTimeout,
  type Clock,
} from '@emdash/shared/scheduling';
import type { ContractClient } from '../api/client';
import { connect } from '../api/connect';
import type { ContractDefinitions } from '../api/define';
import { client as createClient } from '../rpc/client';
import { WorkerLink } from './link';
import { forwardWorkerLogs } from './logging';
import { WORKER_SHUTDOWN_SIGNAL } from './protocol';
import type {
  ProcessExit,
  WireWorker,
  WireWorkerDefinition,
  WireWorkerState,
  WorkerProcess,
  WorkerProcessSpawner,
  WorkerSupervision,
} from './types';

const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;
const DEFAULT_STABLE_RESET_MS = 60_000;

export const DEFAULT_WORKER_SUPERVISION: WorkerSupervision = {
  restart: 'on-failure',
  schedule: retrySchedule({ delaysMs: [250, 1_000, 2_500], repeatLast: true, maxRetries: 5 }),
};

export type WorkerSlotOptions<Defs extends ContractDefinitions> = {
  definition: WireWorkerDefinition<Defs>;
  scope: Scope;
  processSpawner: WorkerProcessSpawner;
  clock?: Clock;
  logger: Logger;
  defaultReadyTimeoutMs?: number;
};

type CurrentGeneration = {
  generation: number;
  process: WorkerProcess;
  exit: Promise<ProcessExit>;
};

/** Retries used by one supervisor, and when its current generation became ready. */
type RetryBudget = {
  attempt: number;
  readyAt: number | undefined;
};

class WorkerExitedBeforeReady extends Error {
  constructor(
    readonly exit: ProcessExit,
    message = `Worker exited before ready (code ${exit.code})`,
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}

/** The process never started: retried like an exit before ready, reported with its cause. */
class WorkerSpawnFailed extends WorkerExitedBeforeReady {
  constructor(cause: unknown) {
    super(
      { code: null, signal: null },
      `Worker failed to spawn: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    );
  }
}

export class WorkerSlot<Defs extends ContractDefinitions> implements WireWorker<Defs> {
  private link = new WorkerLink();
  private readonly stateEmitter = createEmitter<WireWorkerState>();
  private stableClient: ContractClient<Defs>;
  private readonly clock: Clock;
  private readonly supervision: WorkerSupervision;
  private stateValue: WireWorkerState = { kind: 'idle' };
  private generation = 0;
  private current: CurrentGeneration | undefined;
  private supervisor: Run<void> | undefined;
  private startPromise: Promise<ContractClient<Defs>> | undefined;
  private readonly readyWaiters = new Set<Deferred<ContractClient<Defs>>>();
  private transitionTail: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: WorkerSlotOptions<Defs>) {
    this.clock = options.clock ?? monotonicClock;
    this.supervision = options.definition.supervision ?? DEFAULT_WORKER_SUPERVISION;
    this.stableClient = this.connectClient();
    options.scope.add(() => this.dispose());
  }

  get name(): string {
    return this.options.definition.name;
  }

  get state(): WireWorkerState {
    return this.stateValue;
  }

  ready(): Promise<ContractClient<Defs>> {
    if (this.stateValue.kind === 'ready') return Promise.resolve(this.stableClient);
    if (this.disposed || this.options.scope.disposed) {
      return Promise.reject(new Error(`Wire worker '${this.name}' is disposed`));
    }
    if (!this.startPromise) {
      const waiter = createDeferred<ContractClient<Defs>>();
      this.readyWaiters.add(waiter);
      this.startPromise = waiter.promise.finally(() => {
        this.readyWaiters.delete(waiter);
        this.startPromise = undefined;
      });
      void this.transition(async () => {
        if (!this.supervisor || this.supervisor.signal.aborted) {
          // The client of a failed worker stays failed: start over with a new one.
          if (this.link.failed && !this.disposed) {
            this.link = new WorkerLink();
            this.stableClient = this.connectClient();
          }
          const supervisor = this.options.scope.run(
            'supervise',
            async (signal) => await this.supervise(signal),
            { onFailure: 'report' }
          );
          this.supervisor = supervisor;
          void supervisor.exit.then(
            () => {
              if (this.supervisor === supervisor) this.supervisor = undefined;
            },
            () => {
              if (this.supervisor === supervisor) this.supervisor = undefined;
            }
          );
        }
      });
    }
    return this.startPromise;
  }

  async stop(): Promise<void> {
    await this.transition(async () => {
      if (this.disposed || this.stateValue.kind === 'idle' || this.stateValue.kind === 'disposed') {
        return;
      }
      this.setState({ kind: 'stopping' });
      this.supervisor?.cancel(new Error(`Wire worker '${this.name}' stopped`));
      this.supervisor = undefined;
      await this.stopCurrentGeneration();
      this.rejectReadyWaiters(new Error(`Wire worker '${this.name}' stopped`));
      this.setState({ kind: 'idle' });
    });
  }

  onStateChanged(cb: (state: WireWorkerState) => void): Unsubscribe {
    return this.stateEmitter.subscribe(cb);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    await this.stop();
    this.disposed = true;
    this.link.close();
    this.setState({ kind: 'disposed' });
  }

  private connectClient(): ContractClient<Defs> {
    return createClient(
      this.options.definition.contract,
      connect(this.link, { clock: this.clock })
    );
  }

  private async supervise(signal: AbortSignal): Promise<void> {
    const budget: RetryBudget = { attempt: 0, readyAt: undefined };
    for (;;) {
      if (signal.aborted || this.disposed) return;
      const generation = ++this.generation;
      budget.readyAt = undefined;
      try {
        const exit = await this.runGeneration(generation, budget, signal);
        if (signal.aborted || this.disposed) return;
        const delay = this.retryDelay(exit, budget.attempt);
        if (delay === undefined) {
          const error = new Error(
            `Worker '${this.name}' exited (code ${exit.code}, signal ${exit.signal ?? null})`
          );
          this.fail({ kind: 'failed', attempts: budget.attempt + 1, lastExit: exit }, error);
          return;
        }
        this.setState({
          kind: 'restarting',
          generation,
          attempt: budget.attempt,
          lastExit: exit,
        });
        await this.clock.sleep(delay, { signal, unref: true });
        budget.attempt += 1;
      } catch (error) {
        if (signal.aborted || this.disposed) return;
        if (error instanceof WorkerExitedBeforeReady) {
          const delay = this.retryDelay(error.exit, budget.attempt);
          if (delay === undefined) {
            this.fail(
              { kind: 'failed', attempts: budget.attempt + 1, lastExit: error.exit },
              error
            );
            return;
          }
          this.setState({
            kind: 'restarting',
            generation,
            attempt: budget.attempt,
            lastExit: error.exit,
          });
          await this.clock.sleep(delay, { signal, unref: true });
          budget.attempt += 1;
          continue;
        }
        this.fail({ kind: 'failed', attempts: budget.attempt + 1, error }, error);
        return;
      }
    }
  }

  /** Supervision gave up: everything waiting on this worker fails now, with the cause. */
  private fail(state: Extract<WireWorkerState, { kind: 'failed' }>, error: unknown): void {
    // Cleared here, not when the run settles, so a ready() from an observer starts over.
    this.supervisor = undefined;
    this.link.fail(error);
    this.rejectReadyWaiters(error);
    this.setState(state);
  }

  private async runGeneration(
    generation: number,
    budget: RetryBudget,
    signal: AbortSignal
  ): Promise<ProcessExit> {
    const { attempt } = budget;
    const generationScope = this.options.scope.child(`generation:${generation}`);
    let process: WorkerProcess | undefined;
    let exit: Promise<ProcessExit> | undefined;
    let stopped = false;
    this.setState({ kind: 'starting', generation, attempt });
    try {
      try {
        process = await this.options.processSpawner.spawn(
          this.options.definition.process(),
          generationScope
        );
      } catch (error) {
        this.options.logger.warn('worker process failed to spawn', {
          worker: this.name,
          generation,
          error,
        });
        throw new WorkerSpawnFailed(error);
      }
      exit = this.waitForExit(generation, process, budget);
      // Stopped while spawning: a replacement generation may already own the link.
      signal.throwIfAborted();
      this.current = { generation, process, exit };
      this.link.attach(generation, process);
      generationScope.add(
        process.onMessage((message) => this.link.handleMessage(generation, message))
      );
      generationScope.add(
        forwardWorkerLogs(process, this.options.logger, { source: `${this.name}-runtime` })
      );
      await this.options.definition.setup?.({ generation, process, scope: generationScope });

      // Releases the ready timer and listener as soon as either side settles.
      const readyWait = new AbortController();
      await Promise.race([
        this.waitForReady(generation, AbortSignal.any([signal, readyWait.signal])),
        exit.then((value) => {
          throw new WorkerExitedBeforeReady(value);
        }),
      ]).finally(() => readyWait.abort());

      budget.readyAt = this.clock.now();
      this.link.markReady(generation);
      this.setState({ kind: 'ready', generation, attempt, pid: process.pid });
      this.resolveReadyWaiters();

      const terminalExit = await Promise.race([
        exit,
        waitForAbort(signal).then((reason) => {
          throw reason;
        }),
      ]);
      this.link.detach(generation, terminalExit);
      return terminalExit;
    } catch (error) {
      // A worker that missed its ready deadline is still running: stop it once.
      if (isTimeout(error) && process && exit) {
        stopped = true;
        await this.stopProcess(process, generation, exit);
        await exit;
      }
      throw error;
    } finally {
      if (signal.aborted && process && exit && !stopped)
        await this.stopProcess(process, generation, exit);
      if (this.current?.generation === generation) this.current = undefined;
      await generationScope.dispose();
    }
  }

  private waitForReady(generation: number, signal: AbortSignal): Promise<void> {
    if (this.link.hasReadySignal(generation)) return Promise.resolve();
    return runWithTimeout(
      (timeoutSignal) =>
        new Promise<void>((resolve, reject) => {
          const unsubscribe = this.link.onReady((readyGeneration) => {
            if (readyGeneration !== generation) return;
            cleanup();
            resolve();
          });
          const onAbort = (): void => {
            cleanup();
            reject(timeoutSignal.reason ?? new Error('Worker readiness cancelled'));
          };
          timeoutSignal.addEventListener('abort', onAbort, { once: true });
          function cleanup(): void {
            unsubscribe();
            timeoutSignal.removeEventListener('abort', onAbort);
          }
        }),
      {
        timeoutMs:
          this.options.definition.readyTimeoutMs ??
          this.options.defaultReadyTimeoutMs ??
          DEFAULT_READY_TIMEOUT_MS,
        clock: this.clock,
        signal,
      }
    ).catch((error: unknown) => {
      if (isTimeout(error)) error.message = `Worker '${this.name}' was not ready: ${error.message}`;
      throw error;
    });
  }

  private waitForExit(
    generation: number,
    process: WorkerProcess,
    budget: RetryBudget
  ): Promise<ProcessExit> {
    return new Promise((resolve) => {
      const unsubscribe = process.onExit((exit) => {
        unsubscribe();
        if (
          budget.readyAt !== undefined &&
          this.clock.now() - budget.readyAt >= this.stableResetMs()
        ) {
          budget.attempt = 0;
        }
        const level = this.shouldRestart(exit, budget.attempt)
          ? 'warn'
          : exit.code
            ? 'error'
            : 'info';
        this.options.logger[level]('worker process exited', {
          worker: this.name,
          generation,
          ...exit,
        });
        resolve(exit);
      });
    });
  }

  private async stopCurrentGeneration(): Promise<void> {
    const current = this.current;
    if (!current) return;
    await this.stopProcess(current.process, current.generation, current.exit);
  }

  private async stopProcess(
    process: WorkerProcess,
    generation: number,
    exit: Promise<ProcessExit>
  ): Promise<void> {
    try {
      process.send(WORKER_SHUTDOWN_SIGNAL);
    } catch {}

    const grace = new AbortController();
    const exited = await Promise.race([
      exit.then(() => true),
      this.clock
        .sleep(this.shutdownGraceMs(), { unref: true, signal: grace.signal })
        .then(() => false)
        .catch(() => false),
    ]);
    grace.abort();

    // Even when a newer generation is current: nothing else would ever kill this one.
    if (!exited) await process.kill();
    this.link.detach(generation);
  }

  private retryDelay(exit: ProcessExit, attempt: number): number | undefined {
    if (!this.shouldRestart(exit, attempt)) return undefined;
    if (this.supervision.restart !== 'on-failure') return undefined;
    return this.supervision.schedule.delayFor(attempt);
  }

  private shouldRestart(exit: ProcessExit, attempt: number): boolean {
    if (this.supervision.restart !== 'on-failure') return false;
    if (exit.code === 0 && exit.signal == null) return false;
    return this.supervision.schedule.delayFor(attempt) !== undefined;
  }

  private stableResetMs(): number {
    if (this.supervision.restart !== 'on-failure') return DEFAULT_STABLE_RESET_MS;
    return this.supervision.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
  }

  private shutdownGraceMs(): number {
    return this.options.definition.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  }

  private setState(state: WireWorkerState): void {
    this.stateValue = state;
    this.stateEmitter.emit(state);
  }

  private resolveReadyWaiters(): void {
    for (const waiter of [...this.readyWaiters]) {
      waiter.resolve(this.stableClient);
    }
    this.readyWaiters.clear();
  }

  private rejectReadyWaiters(error: unknown): void {
    for (const waiter of [...this.readyWaiters]) {
      waiter.reject(error);
    }
    this.readyWaiters.clear();
  }

  private transition<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.transitionTail.then(operation, operation);
    this.transitionTail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

function isTimeout(error: unknown): error is Error {
  return error instanceof Error && error.name === 'TimeoutError';
}

function waitForAbort(signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) return Promise.resolve(signal.reason);
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(signal.reason), { once: true });
  });
}

type Deferred<T> = {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}
