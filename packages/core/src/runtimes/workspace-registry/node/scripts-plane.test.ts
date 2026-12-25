import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { createController } from '@emdash/wire/rpc';
import { cell, expose, family, type Cell } from '@emdash/wire/state';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// oxlint-disable-next-line emdash/core-module-boundaries -- the registry sequences lifecycle scripts through the scripts runtime (activation-scripts-via-terminals spec); the contract has no services-level home yet
import { scriptsContract } from '#runtimes/scripts/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import type { ScriptRuns, ScriptRunState, StopScriptRunInput } from '#runtimes/scripts/api';
import {
  createScriptsPlaneRunner,
  ScriptRunsObserver,
  type ObservedScriptRun,
} from './scripts-plane';

// Unit tests for the observation seam: the observer surfaces run transitions exactly
// once, and a run vanishing from the model without settling (a scripts worker
// restart) surfaces as a synthetic cancelled transition.

async function eventually(assertion: () => void, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - started > timeoutMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

function run(partial: Partial<ScriptRunState> & Pick<ScriptRunState, 'runId'>): ScriptRunState {
  return {
    script: 'setup',
    provenance: 'manual',
    status: 'running',
    startedAt: 1,
    outputTail: '',
    ...partial,
  };
}

describe('ScriptRunsObserver', () => {
  const states = family<{ workspacePath: string }, Cell<ScriptRuns>>(() => cell<ScriptRuns>({}), {
    name: 'fake-script-runs',
  });
  let wire: TestWire<typeof scriptsContract>;
  let observer: ScriptRunsObserver;
  let seen: ObservedScriptRun[];

  beforeEach(() => {
    seen = [];
    const runsHost = expose(scriptsContract.runs, {
      current: (key, scope) => {
        scope.add(states.retain(key));
        return states(key);
      },
    });
    const unused = () => {
      throw new Error('not exercised by these tests');
    };
    const devServersHost = expose(scriptsContract.devServers, { list: cell({}) });
    wire = createTestWire(
      scriptsContract,
      createController(scriptsContract, {
        runs: runsHost,
        devServers: devServersHost,
        output: unused,
        start: unused,
        wait: unused,
        stop: unused,
        sendInput: unused,
        resize: unused,
      })
    );
    observer = new ScriptRunsObserver({
      client: wire.client,
      onRun: (observedRun) => {
        seen.push(observedRun);
      },
    });
  });

  afterEach(() => {
    observer.dispose();
    wire.dispose();
    vi.restoreAllMocks();
  });

  it('surfaces each run transition once and ignores repeats', async () => {
    observer.sync(new Set(['/ws/a']));
    states({ workspacePath: '/ws/a' }).update(() => ({ setup: run({ runId: 'r1' }) }));
    await eventually(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({
      workspacePath: '/ws/a',
      script: 'setup',
      status: 'running',
      provenance: 'manual',
    });

    // Same runId + status again (e.g. an output-tail update): no new transition.
    states({ workspacePath: '/ws/a' }).update(() => ({
      setup: run({ runId: 'r1', outputTail: 'chatter' }),
    }));
    states({ workspacePath: '/ws/a' }).update(() => ({
      setup: run({ runId: 'r1', status: 'succeeded', finishedAt: 2 }),
    }));
    await eventually(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toMatchObject({ status: 'succeeded' });
  });

  it('a running run vanishing from the model settles as cancelled (worker restart)', async () => {
    observer.sync(new Set(['/ws/a']));
    states({ workspacePath: '/ws/a' }).update(() => ({ run: run({ runId: 'r1', script: 'run' }) }));
    await eventually(() => expect(seen).toHaveLength(1));

    states({ workspacePath: '/ws/a' }).update(() => ({}));
    await eventually(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toMatchObject({
      script: 'run',
      runId: 'r1',
      status: 'cancelled',
      message: 'Interrupted by a scripts runtime restart',
    });
  });

  it('settlement joins the observation write and a late running update cannot undo it', async () => {
    observer.dispose();
    const persisted = deferred<void>();
    observer = new ScriptRunsObserver({
      client: wire.client,
      onRun: async (observedRun) => {
        seen.push(observedRun);
        await persisted.promise;
      },
    });
    observer.sync(new Set(['/ws/a']));
    const settled = run({ runId: 'r1', status: 'succeeded', finishedAt: 2 });
    states({ workspacePath: '/ws/a' }).update(() => ({ setup: settled }));
    await eventually(() => expect(seen).toHaveLength(1));
    let returned = false;
    const settlement = observer.settle('/ws/a', settled).then(() => {
      returned = true;
    });
    await Promise.resolve();
    expect(returned).toBe(false);
    persisted.resolve();
    await settlement;
    expect(seen).toHaveLength(1);
    states({ workspacePath: '/ws/a' }).update(() => ({ setup: run({ runId: 'r1' }) }));
    await observer.refresh('/ws/a');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.status).toBe('succeeded');
  });

  it('a failed run write is retried and does not poison refresh', async () => {
    observer.dispose();
    let attempts = 0;
    observer = new ScriptRunsObserver({
      client: wire.client,
      onRun: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('temporary write failure');
      },
    });
    const observed = run({ runId: 'r1', status: 'succeeded', finishedAt: 2 });

    await expect(observer.settle('/ws/a', observed)).rejects.toThrow('temporary write failure');
    await expect(observer.settle('/ws/a', observed)).resolves.toBeUndefined();
    await expect(observer.refresh('/ws/a')).resolves.toMatchObject({});
    expect(attempts).toBe(2);
  });

  it('a settled run vanishing from the model is not a cancellation', async () => {
    observer.sync(new Set(['/ws/a']));
    states({ workspacePath: '/ws/a' }).update(() => ({
      setup: run({ runId: 'r1', status: 'failed', finishedAt: 2 }),
    }));
    await eventually(() => expect(seen).toHaveLength(1));

    states({ workspacePath: '/ws/a' }).update(() => ({}));
    // Nothing further: removal of a settled run (workspace removal) is silent.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toHaveLength(1);
  });

  it('unsynced paths stop being observed', async () => {
    observer.sync(new Set(['/ws/a']));
    states({ workspacePath: '/ws/a' }).update(() => ({ setup: run({ runId: 'r1' }) }));
    await eventually(() => expect(seen).toHaveLength(1));

    observer.sync(new Set());
    states({ workspacePath: '/ws/a' }).update(() => ({
      setup: run({ runId: 'r1', status: 'succeeded', finishedAt: 2 }),
    }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toHaveLength(1);
  });
});

describe('createScriptsPlaneRunner', () => {
  it('reports a run replaced before it spawned without waiting on it', async () => {
    const wait = vi.fn();
    const runner = createScriptsPlaneRunner({
      client: {
        start: async () => ({
          success: true as const,
          data: run({ runId: 'r1', status: 'cancelled', message: 'Replaced by a newer run' }),
        }),
        stop: vi.fn(),
        wait,
      } as never,
      factsFor: async () => ({ workspaceId: 'ws-1' }),
    });

    const outcome = await runner.run({
      id: 'setup',
      cwd: '/work/task',
      command: 'pnpm install',
      shellSetup: '',
      env: {},
    } as never);

    expect(outcome).toMatchObject({ status: 'cancelled' });
    expect(wait).not.toHaveBeenCalled();
  });

  describe('over a wire connection', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A scripts wire whose run settles only when the test finishes it, or on stop. */
    function slowScriptsWire() {
      const settled = deferred<ScriptRunState>();
      const stop = vi.fn(async (input: StopScriptRunInput) => {
        settled.resolve(run({ runId: 'r1', script: input.script, status: 'cancelled' }));
        return ok(undefined);
      });
      const unused = () => {
        throw new Error('not exercised by these tests');
      };
      const wire = createTestWire(
        scriptsContract,
        createController(scriptsContract, {
          runs: expose(scriptsContract.runs, { current: cell<ScriptRuns>({}) }),
          devServers: expose(scriptsContract.devServers, { list: cell({}) }),
          output: unused,
          start: async (input) => ok(run({ runId: 'r1', script: input.script })),
          wait: async () => ok(await settled.promise),
          stop,
          sendInput: unused,
          resize: unused,
        })
      );
      const runner = createScriptsPlaneRunner({
        client: wire.client,
        factsFor: async () => ({ workspaceId: 'ws-1' }),
      });
      return { wire, runner, stop, finish: (state: ScriptRunState) => settled.resolve(state) };
    }

    it('keeps waiting on a script that runs past the default call deadline', async () => {
      const scripts = slowScriptsWire();
      try {
        const outcome = scripts.runner.run({
          id: 'setup',
          cwd: '/work/task',
          command: 'pnpm install',
          shellSetup: '',
          env: {},
        });
        let early: unknown = 'pending';
        void outcome.then(
          (value) => (early = value),
          (error: unknown) => (early = error)
        );

        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(early).toBe('pending');

        scripts.finish(run({ runId: 'r1', status: 'succeeded', finishedAt: 2 }));
        await expect(outcome).resolves.toMatchObject({ status: 'succeeded' });
      } finally {
        await scripts.wire.dispose();
      }
    });

    it('still stops a long-running script when the caller aborts', async () => {
      const scripts = slowScriptsWire();
      try {
        const controller = new AbortController();
        const outcome = scripts.runner.run({
          id: 'run',
          cwd: '/work/task',
          command: 'pnpm dev',
          shellSetup: '',
          env: {},
          signal: controller.signal,
        });
        void outcome.catch(() => undefined);

        await vi.advanceTimersByTimeAsync(31_000);
        controller.abort();
        await vi.advanceTimersByTimeAsync(0);

        expect(scripts.stop).toHaveBeenCalledTimes(1);
        expect(scripts.stop.mock.calls[0]?.[0]).toEqual({
          workspacePath: '/work/task',
          script: 'run',
        });
        await expect(outcome).resolves.toMatchObject({ status: 'cancelled' });
      } finally {
        await scripts.wire.dispose();
      }
    });
  });
});
