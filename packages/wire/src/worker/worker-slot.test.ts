import { createScope, type Run, type RunExit, type Scope } from '@emdash/shared/concurrency';
import { retrySchedules, TimeoutError } from '@emdash/shared/scheduling';
import { createManualClock, createStubLogger, deferred } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineContract, procedure } from '../api/define';
import { createController } from '../rpc/controller';
import { FakeWorkerProcessSpawner } from '../testing';
import { defineWireComponent, requireContract } from './component';
import { createWireWorkerHost } from './host';
import { WORKER_SHUTDOWN_SIGNAL } from './protocol';
import { runWireComponentWorker } from './run-component-worker';
import { WORKER_NAME_ENV_VAR, type WorkerParentPort } from './types';

const api = defineContract({
  ping: procedure({ input: z.string(), output: z.string() }),
});

const apiComponent = defineWireComponent({
  id: 'demo',
  contract: api,
  requirements: {},
  configSchema: z.object({}),
  create: ({ instance, scope }) =>
    instance({
      scope,
      controller: createController(api, {
        ping: (input) => `pong:${input}`,
      }),
    }),
});

const fatalComponent = defineWireComponent({
  id: 'fatal-demo',
  contract: api,
  requirements: {},
  configSchema: z.object({}),
  create: ({ fatal, instance, scope }) =>
    instance({
      scope,
      controller: createController(api, {
        ping: (input) => {
          if (input === 'fail') fatal(new Error('component poisoned'));
          return `pong:${input}`;
        },
      }),
    }),
});

const hangingComponent = defineWireComponent({
  id: 'hanging-demo',
  contract: api,
  requirements: {},
  configSchema: z.object({}),
  create: ({ instance, scope }) =>
    instance({
      scope,
      controller: createController(api, {
        ping: (input) => (input === 'hang' ? new Promise<string>(() => {}) : `pong:${input}`),
      }),
    }),
});

const dependencyApi = defineContract({
  suffix: procedure({ input: z.string(), output: z.string() }),
});

describe('WireWorkerHost and WorkerSlot', () => {
  it('lazily starts a worker and keeps a stable client', async () => {
    const spawner = new FakeWorkerProcessSpawner();
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner });
    const worker = host.create(apiComponent, {
      name: 'demo',
      executable: 'worker',
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
    });

    expect('client' in worker).toBe(false);

    const ready = worker.ready();
    await flush();
    void startChild(spawner.latest());
    const firstClient = await ready;
    const secondClient = await worker.ready();

    await expect(firstClient.ping('one')).resolves.toBe('pong:one');
    expect(secondClient).toBe(firstClient);

    await host.dispose();
  });

  it('injects the worker name into the spawned process environment', async () => {
    const spawner = new FakeWorkerProcessSpawner();
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner });
    const worker = host.create(apiComponent, {
      name: 'custom-demo',
      executable: 'worker',
      env: {
        EXISTING_VALUE: 'preserved',
        [WORKER_NAME_ENV_VAR]: 'overridden',
      },
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
    });

    const ready = worker.ready();
    await flush();
    expect(spawner.latest().spec.env).toEqual({
      EXISTING_VALUE: 'preserved',
      [WORKER_NAME_ENV_VAR]: 'custom-demo',
    });
    void startChild(spawner.latest());
    await ready;

    await host.dispose();
  });

  it('restarts failed generations without replacing the public client', async () => {
    const clock = createManualClock();
    const spawner = new FakeWorkerProcessSpawner();
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner, clock });
    const worker = host.create(apiComponent, {
      name: 'demo',
      executable: 'worker',
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
      supervision: {
        restart: 'on-failure',
        schedule: retrySchedules.sequence([0]),
      },
    });

    const ready = worker.ready();
    await flush();
    void startChild(spawner.latest());
    const firstClient = await ready;
    const previousGeneration = worker.state.kind === 'ready' ? worker.state.generation : 0;
    spawner.latest().emitExit({ code: 1 });
    await clock.runAll();
    await waitFor(() => spawner.processes.length === 2);
    void startChild(spawner.latest());
    await waitFor(
      () => worker.state.kind === 'ready' && worker.state.generation > previousGeneration
    );

    expect(await worker.ready()).toBe(firstClient);
    await expect(firstClient.ping('two')).resolves.toBe('pong:two');
    expect(spawner.processes).toHaveLength(2);

    await host.dispose();
  });

  it('fails in-flight calls cleanly when a worker dies and restarts it', async () => {
    const clock = createManualClock();
    const spawner = new FakeWorkerProcessSpawner();
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner, clock });
    const worker = host.create(hangingComponent, {
      name: 'demo',
      executable: 'worker',
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
      supervision: { restart: 'on-failure', schedule: retrySchedules.sequence([0]) },
    });

    const ready = worker.ready();
    await flush();
    void startHangingChild(spawner.latest());
    const client = await ready;
    const inFlight = client.ping('hang');
    await waitFor(() => spawner.latest().parentMessages.length > 0);

    // The worker dies (the OOM killer, in #3442) with the call in flight.
    spawner.latest().kill();
    await expect(inFlight).rejects.toMatchObject({ code: 'DISCONNECTED' });

    await clock.runAll();
    await waitFor(() => spawner.processes.length === 2);
    void startHangingChild(spawner.latest());
    await waitFor(() => worker.state.kind === 'ready');
    await expect(client.ping('two')).resolves.toBe('pong:two');

    await host.dispose();
  });

  it('retries a worker that fails to spawn, and reports the real error when it gives up', async () => {
    const clock = createManualClock();
    const fake = new FakeWorkerProcessSpawner();
    let failures = 1;
    const spawner = {
      spawn: async (spec: Parameters<FakeWorkerProcessSpawner['spawn']>[0], scope: Scope) => {
        if (failures-- > 0) throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
        return fake.spawn(spec, scope);
      },
    };
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner, clock });
    const options = {
      executable: 'worker',
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
      supervision: { restart: 'on-failure' as const, schedule: retrySchedules.sequence([0]) },
    };

    const recovering = host.create(apiComponent, { ...options, name: 'recovering' });
    const ready = recovering.ready();
    await clock.runAll();
    await waitFor(() => fake.processes.length === 1);
    void startChild(fake.latest());
    await expect((await ready).ping('one')).resolves.toBe('pong:one');

    failures = 2;
    const failing = host.create(apiComponent, { ...options, name: 'failing' });
    const failed = failing.ready();
    failed.catch(() => {});
    await clock.runAll();
    await expect(failed).rejects.toThrow('Worker failed to spawn: spawn EACCES');
    expect(failing.state).toMatchObject({ kind: 'failed', attempts: 2 });

    await host.dispose();
  });

  it('restarts a generation that reports an unrecoverable component failure', async () => {
    const clock = createManualClock();
    const spawner = new FakeWorkerProcessSpawner();
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner, clock });
    const worker = host.create(fatalComponent, {
      executable: 'worker',
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
      supervision: {
        restart: 'on-failure',
        schedule: retrySchedules.sequence([0]),
      },
    });

    const ready = worker.ready();
    await flush();
    const first = spawner.latest();
    let firstExitCode: number | undefined;
    void runWireComponentWorker(fatalComponent, {
      port: first.childPort,
      exit: (code) => {
        firstExitCode = code;
        first.emitExit({ code });
      },
    });
    const client = await ready;
    const previousGeneration = worker.state.kind === 'ready' ? worker.state.generation : 0;
    const restarting = new Promise<void>((resolve) => {
      const unsubscribe = worker.onStateChanged((state) => {
        if (state.kind !== 'restarting') return;
        unsubscribe();
        resolve();
      });
    });

    void client.ping('fail').catch(() => {});
    await waitFor(() => firstExitCode !== undefined);
    expect(firstExitCode).toBe(1);
    await restarting;
    await clock.runAll();
    await waitFor(() => spawner.processes.length === 2);
    const second = spawner.latest();
    void runWireComponentWorker(fatalComponent, {
      port: second.childPort,
      exit: (code) => second.emitExit({ code }),
    });
    await waitFor(
      () => worker.state.kind === 'ready' && worker.state.generation > previousGeneration
    );

    await expect(client.ping('healthy')).resolves.toBe('pong:healthy');
    await host.dispose();
  });

  describe('ready deadline', () => {
    function createDeadlineHost(options: { retryExits?: boolean } = {}) {
      const clock = createManualClock();
      const spawner = new FakeWorkerProcessSpawner();
      const host = createWireWorkerHost({
        scope: createScope({ label: 'root' }),
        processSpawner: spawner,
        clock,
        defaults: { readyTimeoutMs: 30_000 },
      });
      // Production shutdown grace (1 s): no shutdownGraceMs override.
      const worker = host.create(apiComponent, {
        name: 'demo',
        executable: 'worker',
        dependencies: {},
        config: {},
        ...(options.retryExits === false && {
          supervision: { restart: 'on-failure' as const, schedule: retrySchedules.sequence([]) },
        }),
      });
      const outcome = worker.ready().then(
        () => 'ready',
        (error: unknown) => error
      );
      return { clock, spawner, host, worker, outcome };
    }

    /** Spawned, set up, and racing its ready deadline; the manual clock has not moved. */
    async function waitUntilArmed(spawner: FakeWorkerProcessSpawner) {
      await waitFor(() => spawner.processes.length === 1);
      await flush();
      await flush();
    }

    it('fails a silent worker exactly at its deadline, names it, and stops it once', async () => {
      const { clock, spawner, host, worker, outcome } = createDeadlineHost();
      await waitUntilArmed(spawner);
      const child = spawner.latest();
      const exits: unknown[] = [];
      child.onExit((exit) => exits.push(exit));
      child.childPort.onMessage((message) => {
        if (message === WORKER_SHUTDOWN_SIGNAL) child.emitExit({ code: 0, signal: null });
      });

      await clock.advanceTo(29_999);
      expect(worker.state.kind).toBe('starting');
      await clock.advanceTo(30_000);

      const error = await outcome;
      expect(error).toBeInstanceOf(TimeoutError);
      expect(error).toHaveProperty(
        'message',
        "Worker 'demo' was not ready: Operation timed out after 30000ms"
      );
      expect(worker.state.kind).toBe('failed');
      expect(child.parentMessages.filter((m) => m === WORKER_SHUTDOWN_SIGNAL)).toHaveLength(1);
      expect(exits).toEqual([{ code: 0, signal: null }]);
      expect(spawner.processes).toHaveLength(1);
      // The exit won the shutdown grace: nothing is left scheduled.
      await clock.runAll();
      expect(clock.now()).toBe(30_000);
      await host.dispose();
    });

    it('kills a timed-out worker that ignores the shutdown request after the grace period', async () => {
      const { clock, spawner, host, worker, outcome } = createDeadlineHost();
      await waitUntilArmed(spawner);
      const child = spawner.latest();
      const exits: unknown[] = [];
      child.onExit((exit) => exits.push(exit));

      await clock.advanceTo(30_000);
      // The shutdown request is sent and its 1 s grace armed at the deadline.
      await waitFor(() => child.parentMessages.includes(WORKER_SHUTDOWN_SIGNAL));
      await clock.advanceTo(30_999);
      expect(worker.state.kind).toBe('starting');
      expect(exits).toEqual([]);
      await clock.advanceTo(31_000);

      await expect(outcome).resolves.toBeInstanceOf(TimeoutError);
      expect(exits).toEqual([{ code: null, signal: 'SIGKILL' }]);
      await clock.runAll();
      expect(clock.now()).toBe(31_000);
      await host.dispose();
    });

    it('releases the ready deadline as soon as the worker exits before ready', async () => {
      const { clock, spawner, host, outcome } = createDeadlineHost({ retryExits: false });
      await waitUntilArmed(spawner);

      spawner.latest().emitExit({ code: 1, signal: null });

      await expect(outcome).resolves.toHaveProperty(
        'message',
        'Worker exited before ready (code 1)'
      );
      await clock.runAll();
      expect(clock.now()).toBe(0);
      await host.dispose();
    });
  });

  it('fails startup when the retry schedule is exhausted', async () => {
    const clock = createManualClock();
    const spawner = new FakeWorkerProcessSpawner();
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner, clock });
    const worker = host.create(apiComponent, {
      name: 'demo',
      executable: 'worker',
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
      supervision: {
        restart: 'on-failure',
        schedule: retrySchedules.sequence([]),
      },
    });

    const pending = worker.ready();
    await flush();
    spawner.latest().emitExit({ code: 1 });

    await expect(pending).rejects.toThrow('Worker exited before ready');
    expect(worker.state.kind).toBe('failed');
    await host.dispose();
  });

  it('starts workers explicitly and reports structured runtime logs', async () => {
    const { logger, calls } = createStubLogger();
    const spawner = new FakeWorkerProcessSpawner();
    const scope = createScope({ label: 'root', logger });

    const worker = createWireWorkerHost({ scope, processSpawner: spawner, logger }).create(
      apiComponent,
      {
        name: 'demo',
        executable: 'worker',
        dependencies: {},
        config: {},
        shutdownGraceMs: 0,
      }
    );

    scope.run(
      'start-demo',
      async () => {
        await worker.ready();
      },
      { onFailure: 'report' }
    );
    await flush();
    void startChild(spawner.latest());
    await flush();
    spawner.latest().emitStdio('stderr', '{"level":"info","proc":"demo","msg":"child ready"}\n');

    expect(calls).toContainEqual({
      level: 'info',
      message: 'child ready',
      fields: { worker: 'demo', source: 'demo-runtime', proc: 'demo' },
    });
    await scope.dispose();
  });

  it('stops back to idle and can be started again', async () => {
    const spawner = new FakeWorkerProcessSpawner();
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner });
    const worker = host.create(apiComponent, {
      name: 'demo',
      executable: 'worker',
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
    });

    const firstReady = worker.ready();
    await flush();
    void startChild(spawner.latest());
    await firstReady;
    expect(worker.state.kind).toBe('ready');

    await worker.stop();
    expect(worker.state.kind).toBe('idle');
    const firstClient = await firstReady;
    // A call issued while stopped is held until the worker comes back.
    const heldPing = firstClient.ping('stopped');

    const secondReady = worker.ready();
    await waitFor(() => spawner.processes.length === 2);
    void startChild(spawner.latest());
    const secondClient = await secondReady;
    await expect(heldPing).resolves.toBe('pong:stopped');
    await expect(secondClient.ping('again')).resolves.toBe('pong:again');
    await flush();
    await expect(worker.ready()).resolves.toBe(secondClient);
    expect(spawner.processes).toHaveLength(2);

    await host.dispose();
    expect(worker.state.kind).toBe('disposed');
  });

  it('stop after stop/ready keeps the worker stopped', async () => {
    const baseSpawner = new FakeWorkerProcessSpawner();
    const cleanupGate = deferred<void>();
    const spawner = {
      spawn: async (
        spec: Parameters<FakeWorkerProcessSpawner['spawn']>[0],
        generationScope: Scope
      ) => {
        const process = await baseSpawner.spawn(spec, generationScope);
        generationScope.add(() => cleanupGate.promise);
        return process;
      },
      get processes() {
        return baseSpawner.processes;
      },
      latest: () => baseSpawner.latest(),
    };
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner });
    const worker = host.create(apiComponent, {
      name: 'demo',
      executable: 'worker',
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
    });

    const firstReady = worker.ready();
    await flush();
    void startChild(spawner.latest());
    await firstReady;
    const stopped = worker.stop();
    await stopped;

    const secondReady = worker.ready();
    await waitFor(() => spawner.processes.length === 2);
    void startChild(spawner.latest());
    await secondReady;
    cleanupGate.resolve();
    await worker.stop();

    expect(worker.state.kind).toBe('idle');
    await flush();
    expect(spawner.processes).toHaveLength(2);
    await host.dispose();
  });

  it('does not clear a replacement supervisor after the old one finishes', async () => {
    let firstSupervisor = true;
    let releaseFirstSupervisor: (() => void) | undefined;
    let firstSupervisorExit: Promise<unknown> | undefined;
    const baseScope = createScope({ label: 'root' });
    function wrapScope(base: Scope): Scope {
      const run = <A>(
        label: string,
        operation: (signal: AbortSignal) => A | Promise<A>,
        options?: { onFailure?: 'report' | 'close-scope' }
      ): Run<A> => {
        if (label !== 'supervise' || !firstSupervisor) {
          return base.run(label, operation, options);
        }
        firstSupervisor = false;
        const controller = new AbortController();
        let cancelReason: unknown;
        let resolveExit!: (exit: RunExit<A>) => void;
        const exit = new Promise<RunExit<A>>((resolve) => {
          resolveExit = resolve;
        });
        firstSupervisorExit = exit;
        releaseFirstSupervisor = () => controller.abort(cancelReason);
        void Promise.resolve()
          .then(() => operation(controller.signal))
          .then(
            (value) => {
              resolveExit(
                controller.signal.aborted
                  ? { kind: 'cancelled', reason: controller.signal.reason }
                  : { kind: 'success', value }
              );
            },
            (error: unknown) => {
              resolveExit(
                controller.signal.aborted
                  ? { kind: 'cancelled', reason: controller.signal.reason }
                  : { kind: 'failure', error }
              );
            }
          );
        return {
          label,
          startedAt: Date.now(),
          signal: controller.signal,
          exit,
          cancel(reason) {
            cancelReason = reason;
          },
          async value() {
            const result = await exit;
            if (result.kind === 'success') return result.value;
            if (result.kind === 'failure') throw result.error;
            throw result.reason;
          },
        };
      };
      return new Proxy(base, {
        get(target, property, receiver) {
          if (property === 'run') return run;
          if (property === 'child') return (label?: string) => wrapScope(target.child(label));
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }
    const scope = wrapScope(baseScope);
    const baseSpawner = new FakeWorkerProcessSpawner();
    const spawner = {
      spawn: async (...args: Parameters<FakeWorkerProcessSpawner['spawn']>) => {
        if (baseSpawner.processes.length >= 2) {
          throw new Error('unexpected duplicate worker supervisor');
        }
        return baseSpawner.spawn(...args);
      },
      get processes() {
        return baseSpawner.processes;
      },
      latest: () => baseSpawner.latest(),
    };
    const host = createWireWorkerHost({ scope, processSpawner: spawner });
    const worker = host.create(apiComponent, {
      name: 'demo',
      executable: 'worker',
      dependencies: {},
      config: {},
      shutdownGraceMs: 0,
    });

    const firstReady = worker.ready();
    await flush();
    void startChild(spawner.latest());
    await firstReady;
    spawner.latest().kill = () => {};

    await worker.stop();
    const secondReady = worker.ready();
    await waitFor(() => spawner.processes.length === 2);
    void startChild(spawner.latest());
    await secondReady;
    releaseFirstSupervisor?.();
    if (!firstSupervisorExit) throw new Error('supervisor did not start');
    await firstSupervisorExit;
    await flush();

    await worker.stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(worker.state.kind).toBe('idle');
    expect(spawner.processes).toHaveLength(2);
    await host.dispose();
  });

  it('spawns a component worker with explicit bridged dependencies', async () => {
    const spawner = new FakeWorkerProcessSpawner();
    const scope = createScope({ label: 'root' });
    const host = createWireWorkerHost({ scope, processSpawner: spawner });
    const component = defineWireComponent({
      id: 'demo-component',
      contract: api,
      requirements: {
        dependency: requireContract(dependencyApi),
      },
      configSchema: z.object({ prefix: z.string() }),
      create: ({ config, dependencies, instance, scope }) =>
        instance({
          scope,
          controller: createController(api, {
            ping: async (input) =>
              `${config.prefix}:${await dependencies.dependency.suffix(input)}`,
          }),
        }),
    });
    const dependencyController = createController(dependencyApi, {
      suffix: (input) => `dep:${input}`,
    });

    const worker = host.create(component, {
      executable: 'worker',
      dependencies: {
        dependency: dependencyController,
      },
      config: { prefix: 'component' },
      shutdownGraceMs: 0,
    });

    const ready = worker.ready();
    await flush();
    void runWireComponentWorker(component, {
      port: spawner.latest().childPort,
      exit: () => {},
    });
    const client = await ready;

    await expect(client.ping('one')).resolves.toBe('component:dep:one');

    await host.dispose();
  });
});

async function startChild(process: { childPort: WorkerParentPort }) {
  await runWireComponentWorker(apiComponent, { port: process.childPort, exit: () => {} });
}

async function startHangingChild(process: { childPort: WorkerParentPort }) {
  await runWireComponentWorker(hangingComponent, { port: process.childPort, exit: () => {} });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await flush();
    if (predicate()) return;
  }
  throw new Error('Timed out waiting for condition');
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
