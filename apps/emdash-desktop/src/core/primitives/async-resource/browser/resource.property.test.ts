// Model-based property for Resource load/reload/dispose sequencing: a reload request is never
// lost, `loading` stays true until no fetch is due, and nothing fetches after dispose. Each
// command updates a small model and checks the resource against it right after it runs,
// including every `loading` change it caused.
//
// Guards:
// - 3d704f0e84 (#2246) a reload requested during an in-flight load was dropped, so stale data stayed
// - cedbf3a10c (#2246) `loading` dropped to false between an in-flight load and its queued reload
// - 101c1d9b0e (the `invalidate()` part) a reload or event right after dispose() still fetched;
//   the event handler's own disposed check is not guarded separately (it is redundant with
//   `invalidate()`'s for 'reload' events)
import fc from 'fast-check';
import { autorun } from 'mobx';
import { describe, expect, it } from 'vitest';
import { Resource } from './resource';

/** Lets pending promise callbacks (a `finally` and any queued reload) run; no timers. */
const flushTasks = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/**
 * The model: fetches started so far, whether one is in flight and a reload is queued behind it,
 * the data and error of the last completed fetch, and whether the resource was disposed.
 */
type Model = {
  fetches: number;
  inFlight: boolean;
  queued: boolean;
  disposed: boolean;
  data: number | null;
  error: string | undefined;
};

type Real = {
  s: fc.Scheduler;
  resource: Resource<number>;
  /** Fires the subscribed event, if still subscribed. */
  emit: () => void;
  /** Every `loading` value observed, in order; cleared by each command. */
  loadingChanges: boolean[];
  /** Fetches started by the resource. */
  fetches: () => number;
  failures: boolean[];
};

const fails = (real: Real, n: number) => real.failures[n % real.failures.length];

/** Starts a fetch in the model: `loading` turns on if it was off. */
function startFetch(model: Model, changes: boolean[]): void {
  model.fetches += 1;
  model.inFlight = true;
  changes.push(true);
}

/** A reload request (invalidate, or a 'reload' event): queued behind an in-flight fetch. */
function requestReload(model: Model, changes: boolean[]): void {
  if (model.disposed) return;
  if (model.inFlight) model.queued = true;
  else startFetch(model, changes);
}

async function runAndCheck(
  model: Model,
  real: Real,
  expectedChanges: boolean[],
  act: () => void | Promise<void>
): Promise<void> {
  real.loadingChanges.length = 0;
  await act();
  await flushTasks();
  expect(real.loadingChanges, 'loading changes').toEqual(expectedChanges);
  expect(real.fetches(), 'fetches started').toBe(model.fetches);
  expect(real.s.count(), 'fetches in flight').toBe(model.inFlight ? 1 : 0);
  expect(real.resource.loading, 'loading').toBe(model.inFlight);
  expect(real.resource.data, 'data').toBe(model.data);
  expect(real.resource.error, 'error').toBe(model.error);
}

type Cmd = fc.AsyncCommand<Model, Real>;

/** A direct load() joins an in-flight fetch by design, so it is not a reload. */
class LoadCommand implements Cmd {
  // A direct load() after dispose is an explicit request, not covered by the law.
  check = (model: Readonly<Model>) => !model.disposed;
  async run(model: Model, real: Real): Promise<void> {
    const changes: boolean[] = [];
    if (!model.inFlight) startFetch(model, changes);
    await runAndCheck(model, real, changes, () => void real.resource.load());
  }
  toString = () => 'load';
}

class ReloadCommand implements Cmd {
  constructor(readonly via: 'invalidate' | 'event') {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    const changes: boolean[] = [];
    requestReload(model, changes);
    await runAndCheck(model, real, changes, () =>
      this.via === 'invalidate' ? real.resource.invalidate() : real.emit()
    );
  }
  toString = () => this.via;
}

/** dispose(), optionally followed in the same tick by a reload request. */
class DisposeCommand implements Cmd {
  constructor(readonly then: 'invalidate' | 'event' | null) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    model.disposed = true;
    model.queued = false;
    await runAndCheck(model, real, [], () => {
      real.resource.dispose();
      if (this.then === 'invalidate') real.resource.invalidate();
      else if (this.then === 'event') real.emit();
    });
  }
  toString = () => (this.then ? `dispose+${this.then}` : 'dispose');
}

/** Completes the in-flight fetch; a queued reload then starts the next one without a gap. */
class SettleCommand implements Cmd {
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    const changes: boolean[] = [];
    if (model.inFlight) {
      const n = model.fetches;
      if (fails(real, n)) model.error = `fetch ${n} failed`;
      else {
        model.data = n;
        model.error = undefined;
      }
      model.inFlight = false;
      if (model.queued) {
        model.queued = false;
        model.fetches += 1;
        model.inFlight = true;
      } else changes.push(false);
    }
    await runAndCheck(model, real, changes, async () => {
      if (real.s.count() > 0) await real.s.waitOne();
    });
  }
  toString = () => 'settle';
}

const commands = fc.commands(
  [
    fc.constant(new LoadCommand()),
    fc.constantFrom('invalidate' as const, 'event' as const).map((via) => new ReloadCommand(via)),
    fc.constantFrom('invalidate' as const, 'event' as const).map((via) => new ReloadCommand(via)),
    fc
      .constantFrom(null, 'invalidate' as const, 'event' as const)
      .map((then) => new DisposeCommand(then)),
    fc.constant(new SettleCommand()),
    fc.constant(new SettleCommand()),
    fc.constant(new SettleCommand()),
  ],
  { maxCommands: 14 }
);

describe('Resource (property)', () => {
  it('for every interleaving of loads, reloads, events, dispose and fetch completions, a reload is never lost, loading stays true until no fetch is due, and nothing fetches after dispose', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        commands,
        fc.array(fc.boolean(), { minLength: 20, maxLength: 20 }),
        async (s, cmds, failures) => {
          let fetches = 0;
          let emit: (() => void) | undefined;
          const resource = new Resource<number>(() => {
            const n = ++fetches;
            const fail = failures[n % failures.length];
            return s.schedule(Promise.resolve(), `fetch ${n}${fail ? ' fails' : ''}`).then(() => {
              if (fail) throw new Error(`fetch ${n} failed`);
              return n;
            });
          }, [
            {
              kind: 'event',
              subscribe: (handler) => {
                emit = () => handler(undefined);
                return () => {
                  emit = undefined;
                };
              },
              onEvent: 'reload',
            },
          ]);
          const loadingChanges: boolean[] = [];
          let first = true;
          const stopWatching = autorun(() => {
            const loading = resource.loading;
            if (first) first = false;
            else loadingChanges.push(loading);
          });
          const real: Real = {
            s,
            resource,
            emit: () => emit?.(),
            loadingChanges,
            fetches: () => fetches,
            failures,
          };
          const model: Model = {
            fetches: 0,
            inFlight: false,
            queued: false,
            disposed: false,
            data: null,
            error: undefined,
          };
          try {
            // start() subscribes to the event and loads once.
            const startChanges: boolean[] = [];
            startFetch(model, startChanges);
            await runAndCheck(model, real, startChanges, () => resource.start());
            await fc.asyncModelRun(() => ({ model, real }), cmds);
            // Settle what is left: each completion is still checked against the model.
            const settle = new SettleCommand();
            for (let guard = 0; guard < 100 && model.inFlight; guard += 1) {
              await settle.run(model, real);
            }
            expect(resource.loading, 'loading once everything settled').toBe(false);
          } finally {
            stopWatching();
          }
        }
      )
    );
  });
});
