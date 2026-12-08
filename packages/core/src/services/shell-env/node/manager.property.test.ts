import { err, ok } from '@emdash/shared';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { ShellEnvCapture, ShellEnvCaptureError } from './types';

// Law (fc.commands): for every sequence of {refresh, current, finish the running capture with
// success(value) or failure} against the shell-env manager, after every command the manager
// agrees with a model where:
// - refresh starts a capture unless one is running; the first current() starts one too, and
//   later ones start none;
// - current() resolves once no capture is running, with the newest good value;
// - after a successful capture the user env holds its value, and a failed one leaves the last
//   good value in place.
//
// Carries the guarantee of 844511b5ac and 3ca8436417 (one capture started per concurrent
// refresh, and a slow, stale one could overwrite a newer result) over to
// `services/shell-env/node/manager.ts`, which replaced the service those fixes changed.
// Starting a capture on every refresh fails this property.

type Pending = {
  resolve: (
    result: ReturnType<typeof ok<ShellEnvCapture>> | ReturnType<typeof err<ShellEnvCaptureError>>
  ) => void;
};
const captures: Pending[] = [];

vi.mock('./capture', () => ({
  captureShellEnv: vi.fn(
    () =>
      new Promise((resolve) => {
        captures.push({ resolve });
      })
  ),
}));

const { createShellEnvManager } = await import('./manager');

/** Lets every queued promise reaction run, however long the chain. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * The model: whether a capture was ever started, whether one is running, how many started,
 * the newest good value, and for each current() call whether it has resolved and with what.
 */
type Model = {
  started: boolean;
  running: boolean;
  captures: number;
  good: string | undefined;
  currents: Array<{ resolved: boolean; value: string | undefined }>;
};
type Real = {
  manager: ReturnType<typeof createShellEnvManager>;
  currents: Array<{ resolved: boolean; value: string | undefined }>;
};

async function compare(model: Model, real: Real): Promise<void> {
  await settle();
  expect(captures).toHaveLength(model.captures);
  expect(real.currents).toEqual(model.currents);
  expect(real.manager.getUserShellEnv().EMDASH_PROP_VALUE).toBe(model.good);
}

const capture = (value: string): ShellEnvCapture => ({
  env: { EMDASH_PROP_VALUE: value },
  source: 'login-shell',
  capturedAt: 0,
});

/** A capture starts when none is running. */
function startCapture(model: Model): void {
  model.started = true;
  if (model.running) return;
  model.running = true;
  model.captures += 1;
}

class Refresh implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(model: Model, real: Real) {
    void real.manager.refresh();
    startCapture(model);
    await compare(model, real);
  }
  toString = () => 'refresh';
}

class Current implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(model: Model, real: Real) {
    const entry: Model['currents'][number] = { resolved: false, value: undefined };
    real.currents.push(entry);
    void real.manager.current().then((env) => {
      entry.resolved = true;
      entry.value = env.EMDASH_PROP_VALUE;
    });
    // The first current() starts a capture; later ones wait for the running one, if any.
    if (!model.started) startCapture(model);
    model.currents.push(
      model.running ? { resolved: false, value: undefined } : { resolved: true, value: model.good }
    );
    await compare(model, real);
  }
  toString = () => 'current';
}

class Finish implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly value: string,
    readonly succeed: boolean
  ) {}
  check = (model: Readonly<Model>) => model.running;
  async run(model: Model, real: Real) {
    captures
      .at(-1)!
      .resolve(
        this.succeed
          ? ok(capture(this.value))
          : err({ type: 'capture-failed', message: 'probe failed' })
      );
    model.running = false;
    if (this.succeed) model.good = this.value;
    for (const entry of model.currents) {
      if (!entry.resolved) Object.assign(entry, { resolved: true, value: model.good });
    }
    await compare(model, real);
  }
  toString = () => `finish(${this.succeed ? this.value : 'failure'})`;
}

describe('shell-env manager (fc.commands)', () => {
  it('runs one capture at a time and keeps the newest good result', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.commands(
          [
            fc.constant(new Refresh()),
            fc.constant(new Current()),
            fc
              .tuple(fc.stringMatching(/^[a-z]{1,4}$/), fc.boolean())
              .map(([value, succeed]) => new Finish(value, succeed)),
          ],
          { maxCommands: 20 }
        ),
        async (commands) => {
          captures.length = 0;
          const model: Model = {
            started: false,
            running: false,
            captures: 0,
            good: undefined,
            currents: [],
          };
          const real: Real = {
            manager: createShellEnvManager({ target: { PATH: '/usr/bin' } }),
            currents: [],
          };
          try {
            await fc.asyncModelRun(() => ({ model, real }), commands);
          } finally {
            // Settle anything left so no promise outlives the run.
            for (const pending of captures) {
              pending.resolve(err({ type: 'capture-failed', message: 'end' }));
            }
            await settle();
          }
        }
      )
    );
  });
});
