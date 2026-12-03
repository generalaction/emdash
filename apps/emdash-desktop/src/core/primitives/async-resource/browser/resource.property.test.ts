// Model-based property for Resource load/reload/dispose sequencing: a reload request is never
// lost, `loading` stays true until no fetch is due, and nothing fetches after dispose.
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

type Cmd =
  | { type: 'load' }
  | { type: 'invalidate' }
  | { type: 'event' }
  | { type: 'dispose' }
  | { type: 'settleOne' };

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { arbitrary: fc.constant({ type: 'load' as const }), weight: 2 },
  { arbitrary: fc.constant({ type: 'invalidate' as const }), weight: 2 },
  { arbitrary: fc.constant({ type: 'event' as const }), weight: 2 },
  { arbitrary: fc.constant({ type: 'dispose' as const }), weight: 1 },
  { arbitrary: fc.constant({ type: 'settleOne' as const }), weight: 4 }
);

// Every step of the run in order: what the caller did, and what the resource did.
type Step =
  | { kind: 'trigger'; cmd: Cmd['type'] | 'start' }
  | { kind: 'fetch-start'; n: number }
  | { kind: 'loading'; value: boolean };

describe('Resource (property)', () => {
  it('for every interleaving of loads, reloads, events, dispose and fetch completions, a reload is never lost, loading stays true until no fetch is due, and nothing fetches after dispose', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(cmd, { maxLength: 14 }),
        fc.array(fc.boolean(), { minLength: 20, maxLength: 20 }),
        async (s, cmds, failures) => {
          const steps: Step[] = [];
          let fetches = 0;
          let emit: (() => void) | undefined;
          const resource = new Resource<number>(() => {
            const n = ++fetches;
            steps.push({ kind: 'fetch-start', n });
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
          const stopWatching = autorun(() => {
            steps.push({ kind: 'loading', value: resource.loading });
          });

          steps.push({ kind: 'trigger', cmd: 'start' });
          resource.start();
          let disposed = false;
          for (const c of cmds) {
            if (c.type === 'settleOne') {
              if (s.count() > 0) await s.waitOne();
              continue;
            }
            // A direct load() after dispose is an explicit request, not covered by the law.
            if (disposed && c.type === 'load') continue;
            steps.push({ kind: 'trigger', cmd: c.type });
            if (c.type === 'load') void resource.load();
            else if (c.type === 'invalidate') resource.invalidate();
            else if (c.type === 'event') emit?.();
            else {
              resource.dispose();
              disposed = true;
            }
          }
          for (let guard = 0; guard < 100 && s.count() > 0; guard += 1) await s.waitAll();
          // Let the trailing `finally` and any queued reload run.
          await flushTasks();
          for (let guard = 0; guard < 100 && s.count() > 0; guard += 1) {
            await s.waitAll();
            await flushTasks();
          }
          stopWatching();

          // 1. Nothing fetches after dispose.
          const disposeAt = steps.findIndex(
            (step) => step.kind === 'trigger' && step.cmd === 'dispose'
          );
          if (disposeAt !== -1) {
            expect(
              steps.slice(disposeAt).filter((step) => step.kind === 'fetch-start'),
              'fetches after dispose'
            ).toEqual([]);
          }

          // 2. Unless disposed, the last reload request (invalidate or event) is followed by a
          //    fetch that started after it, so its data is never older than the request.
          //    (A direct load() joins an in-flight fetch by design, so it is not a reload.)
          let lastReload = -1;
          steps.forEach((step, index) => {
            if (step.kind === 'trigger' && (step.cmd === 'invalidate' || step.cmd === 'event')) {
              lastReload = index;
            }
          });
          if (disposeAt === -1 && lastReload !== -1) {
            expect(
              steps.slice(lastReload).some((step) => step.kind === 'fetch-start'),
              'reload request without a later fetch'
            ).toBe(true);
          }

          // 3. `loading` only turns on because of a caller's request: once it falls to false,
          //    the next fetch is preceded by a trigger.
          let sawFalseSinceTrigger = false;
          let loadingNow = false;
          for (const step of steps) {
            if (step.kind === 'trigger') sawFalseSinceTrigger = false;
            else if (step.kind === 'loading') {
              loadingNow = step.value;
              if (!step.value) sawFalseSinceTrigger = true;
            } else {
              expect(sawFalseSinceTrigger, `fetch ${step.n} started after loading went false`).toBe(
                false
              );
            }
          }
          // 4. When everything has settled nothing is loading.
          expect(loadingNow).toBe(false);
        }
      )
    );
  });
});
