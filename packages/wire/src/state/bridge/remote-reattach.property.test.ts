import { ok } from '@emdash/shared';
import { createManualClock } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { z } from 'zod';
import { defineContract, liveModel, liveState, mutation } from '../../rpc';
import { createTestWire } from '../../testing';
import { cell, flushStateTurn, peek, snapshot } from '../core';
import { settleAsync } from '../testing';
import { expose } from './expose';
import { remote } from './remote';

/**
 * Law of a `remote()` member whose upstream comes and goes: for every sequence of the upstream
 * becoming unavailable or available, upstream writes, `refresh()` calls and mutations (which
 * fail while the upstream is unavailable), each issued after the previous one settled or while it
 * is still in flight, once the upstream is available and the member is refreshed, that refresh
 * succeeds and the member shows the upstream value, live, and then follows a further upstream
 * change without another refresh (its live updates are restored, not just its snapshot). A failed
 * attachment is never kept: a refresh or mutation that finds one, or that joins one in flight
 * that then fails, attaches again.
 *
 * Not covered: members with several states (a second state left detached passes).
 *
 * Guards:
 * - 1119c33254 attach remote members again after a failed attachment (a member whose first
 *   attachment failed could never recover while observed)
 * - a refresh that joined an attachment in flight failed with it, although the upstream was
 *   available again
 */
const api = defineContract({
  counter: liveModel({
    key: z.object({ id: z.string() }),
    states: { value: liveState({ data: z.object({ count: z.number() }) }) },
    mutations: {
      increment: mutation({
        input: z.object({ by: z.number() }),
        data: z.void(),
        error: z.never(),
      }),
    },
  }),
});

type Step =
  | { kind: 'available'; value: boolean }
  | { kind: 'write' }
  | { kind: 'refresh' }
  | { kind: 'mutate' }
  | { kind: 'turns'; count: number }
  | { kind: 'settle' };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant('available' as const), value: fc.boolean() }),
  fc.record({ kind: fc.constant('write' as const) }),
  fc.record({ kind: fc.constant('refresh' as const) }),
  fc.record({ kind: fc.constant('mutate' as const) }),
  // Lands the next step part-way through whatever is in flight.
  fc.record({ kind: fc.constant('turns' as const), count: fc.integer({ min: 1, max: 40 }) }),
  fc.record({ kind: fc.constant('settle' as const) })
);

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) {
    await settleAsync(4);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

/**
 * Slow property (a whole Wire stack per run): the timeout rule of agents/workflows/testing.md,
 * scaled with the run count, with fast-check interrupting at 80% of it and failing.
 */
const timeoutMs = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('remote member re-attachment', () => {
  it(
    'recovers once the upstream is available, after any history of failed attachments',
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(step, { maxLength: 12 }), async (steps) => {
          let available = false;
          const base = cell({ count: 0 });
          const provider = expose(
            api.counter,
            {
              value: async () => {
                if (!available) throw new Error('source unavailable');
                return base;
              },
            },
            {
              mutations: {
                async increment(context) {
                  const revision = base.update(
                    (previous) => ({ count: previous.count + context.input.by }),
                    { mutationIds: [context.mutationId] }
                  );
                  await context.observed('value', revision);
                  return ok<void>();
                },
              },
            }
          );
          const wire = createTestWire(api, { counter: provider });
          const model = remote(api.counter, wire.client.counter, {
            lingerMs: 5,
            clock: createManualClock(),
          });
          const member = model({ id: 'one' });
          // Observed for the whole run, as a view would.
          const unobserve = member.states.value.__stateNode.observe(() => {});
          const pending: Array<Promise<unknown>> = [];
          try {
            for (const current of steps) {
              if (current.kind === 'available') available = current.value;
              else if (current.kind === 'write')
                base.update((previous) => ({ count: previous.count + 1 }));
              else if (current.kind === 'refresh')
                pending.push(member.states.value.refresh().catch(() => {}));
              else if (current.kind === 'mutate') {
                pending.push(member.mutations.increment({ by: 10 }).catch(() => {}));
              } else if (current.kind === 'turns') await settleAsync(current.count);
              else await settle();
            }
            // An attachment that started before the upstream came back may still be in flight.
            available = true;
            await member.states.value.refresh();
            for (let turn = 0; turn < 40; turn += 1) {
              await settleAsync(4);
              await new Promise<void>((resolve) => setImmediate(resolve));
              flushStateTurn();
              const now = snapshot(member.states.value);
              if (now.status === 'live' && now.value?.count === peek(base).count) break;
            }
            const shown = snapshot(member.states.value);
            if (shown.status !== 'live' || shown.value?.count !== peek(base).count) {
              throw new Error(
                `member shows ${JSON.stringify(shown.value)} (${shown.status}); upstream has ${peek(base).count}`
              );
            }
            // Live again, not just refreshed: a change upstream with no refresh must reach the
            // observed member through its live updates.
            base.update((previous) => ({ count: previous.count + 100 }));
            for (let turn = 0; turn < 40; turn += 1) {
              await settleAsync(4);
              await new Promise<void>((resolve) => setImmediate(resolve));
              flushStateTurn();
              if (snapshot(member.states.value).value?.count === peek(base).count) break;
            }
            const followed = snapshot(member.states.value);
            if (followed.value?.count !== peek(base).count) {
              throw new Error(
                `after recovery the member shows ${JSON.stringify(followed.value)}; upstream changed to ${peek(base).count} (no live updates)`
              );
            }
          } finally {
            unobserve();
            await Promise.all(pending);
            await model.dispose();
            await wire.dispose();
            await provider.dispose();
          }
        }),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );
});
