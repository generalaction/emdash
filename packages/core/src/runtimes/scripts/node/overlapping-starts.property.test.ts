import { deferred } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ScriptsRuntime } from '#runtimes/scripts/node/runtime';
import { FakePtySpawner } from '#services/pty/testing';

// Law (fc.commands): overlapping starts of one script converge on the newest. For every
// sequence of {start, finish the spawn of start #i} on one workspace script, after every
// command the runtime agrees with a model where:
// - a start while a run of the script is active is refused as `run-in-flight`, without
//   spawning; any other start spawns and makes every earlier pending start stale;
// - a spawn that finishes while its start is the newest makes that start `running` and
//   active; a stale one is `cancelled` ("Replaced by a newer run") and its process killed;
// - no start ever reports `spawn-failed`, and at most one spawned process is alive.
//
// Guards:
// - fc04fd1d7a (#3496): a start superseded while its process spawned was reported as
//   `spawn-failed`, shown as an error for a manual run and recorded as a failed step.

/** A start's status, with the message of a cancelled one, or its error type. */
type Outcome = string;

type Model = {
  /** Start indices whose spawn has not finished, with the newest last. */
  pending: number[];
  newest: number | undefined;
  active: boolean;
  outcomes: Array<Outcome | undefined>;
  spawns: number;
  alive: number;
};

type Real = {
  runtime: ScriptsRuntime;
  fake: FakePtySpawner;
  /** The spawn gate of each start that spawned, by start index. */
  gates: Map<number, ReturnType<typeof deferred<void>>>;
  spawnCalled: Array<ReturnType<typeof deferred<void>>>;
  starts: Array<Promise<Outcome>>;
  outcomes: Array<Outcome | undefined>;
};

const INPUT = {
  workspacePath: '/work/trees/task-1',
  script: 'run',
  provenance: 'manual',
  facts: { workspaceId: 'ws-1' },
  command: 'pnpm dev',
  shellSetup: '',
} as const;

function compare(model: Model, real: Real): void {
  expect(real.outcomes).toEqual(model.outcomes);
  expect(real.gates.size).toBe(model.spawns);
  expect(real.fake.processes.filter((process) => process.killCount === 0)).toHaveLength(
    model.alive
  );
}

class StartCommand implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(model: Model, real: Real) {
    const index = real.starts.length;
    model.outcomes.push(undefined);
    real.outcomes.push(undefined);
    const spawnCalled = deferred<void>();
    real.spawnCalled.push(spawnCalled);
    const start = real.runtime.start(INPUT).then((result) => {
      const outcome = !result.success
        ? result.error.type
        : result.data.status === 'cancelled'
          ? `cancelled: ${result.data.message}`
          : result.data.status;
      real.outcomes[index] = outcome;
      return outcome;
    });
    real.starts.push(start);
    if (model.active) {
      model.outcomes[index] = 'run-in-flight';
      await start;
    } else {
      model.spawns += 1;
      model.pending.push(index);
      model.newest = index;
      await spawnCalled.promise;
    }
    compare(model, real);
  }
  toString = () => 'start';
}

class FinishSpawnCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly pick: number) {}
  check = (model: Readonly<Model>) => model.pending.length > 0;
  async run(model: Model, real: Real) {
    const index = model.pending[this.pick % model.pending.length]!;
    model.pending = model.pending.filter((pending) => pending !== index);
    if (index === model.newest) {
      model.outcomes[index] = 'running';
      model.active = true;
      model.alive += 1;
    } else {
      model.outcomes[index] = 'cancelled: Replaced by a newer run';
    }
    real.gates.get(index)!.resolve();
    await real.starts[index];
    compare(model, real);
  }
  toString = () => `finishSpawn(#${this.pick})`;
}

describe('ScriptsRuntime overlapping starts (fc.commands)', () => {
  it('converges on the newest start, whatever order spawns finish in', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.commands(
          [fc.constant(new StartCommand()), fc.nat(7).map((pick) => new FinishSpawnCommand(pick))],
          { maxCommands: 20 }
        ),
        async (commands) => {
          const fake = new FakePtySpawner();
          const real: Real = {
            runtime: undefined as unknown as ScriptsRuntime,
            fake,
            gates: new Map(),
            spawnCalled: [],
            starts: [],
            outcomes: [],
          };
          real.runtime = new ScriptsRuntime({
            spawner: {
              spawn: async (spec) => {
                const gate = deferred<void>();
                // Each start is awaited until it spawns, so the newest start is the caller.
                const waiting = real.starts.length - 1;
                real.gates.set(waiting, gate);
                real.spawnCalled[waiting]!.resolve();
                await gate.promise;
                return fake.spawn(spec);
              },
            },
            userEnv: async () => ({ HOME: '/home/test', PATH: '/usr/bin', SHELL: '/bin/sh' }),
            portProbe: async () => true,
            // The workspace path and shell are POSIX; without this the runtime would read them
            // with the host's path rules.
            platform: 'linux',
          });
          const model: Model = {
            pending: [],
            newest: undefined,
            active: false,
            outcomes: [],
            spawns: 0,
            alive: 0,
          };
          try {
            await fc.asyncModelRun(() => ({ model, real }), commands);
            // Finish every spawn still pending; the workload bounds the loop.
            for (let step = model.pending.length; step > 0; step -= 1) {
              await new FinishSpawnCommand(0).run(model, real);
            }
            expect(real.outcomes).not.toContain('spawn-failed');
            expect(model.alive).toBeLessThanOrEqual(1);
          } finally {
            real.runtime.dispose();
          }
        }
      )
    );
  });
});
