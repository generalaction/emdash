import { ok } from '@emdash/shared';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { z } from 'zod';
import { liveModel, liveState, mutation } from '../../api';
import { cell, flushStateTurn, peek, revisionOf, type Revision } from '../core';
import { settleAsync } from '../testing';
import { expose } from './expose';

/**
 * Law of mutation settlement through `expose()`: for a state exposed directly from a cell (through
 * a sync or an async resolver, warm or cold), a mutation handler that writes the cell any number
 * of times, with or without state turns flushing in between, and then waits on
 * `context.observed(name, revision)` for any revision it wrote (or the one before it started)
 * always settles, and the exposed state then shows the cell's final value, whether a client held it
 * during the mutation (warm) or acquires it only afterwards (cold).
 *
 * Derived exposures are left out: they violate this law (EXPOSE-ACK, a live bug kept in
 * `expose-coalesced-ack.counterexample.test.ts` on branch invariants/1).
 *
 * Not covered: derived, query and family exposures, the `diff` publish mode, and the cursor a
 * mutation returns. A mutation that settles with the previous publication's cursor passes.
 *
 * Guards:
 * - 7fc3614fdb settle mutations against the async source revision (a state served through an
 *   async resolver never settled)
 */
const contract = liveModel({
  key: z.object({ id: z.string() }),
  states: { value: liveState({ data: z.object({ count: z.number() }) }) },
  mutations: {
    write: mutation({ input: z.object({ by: z.number() }), data: z.void(), error: z.never() }),
  },
});

const scenario = fc.record({
  resolver: fc.constantFrom('sync' as const, 'async' as const),
  warm: fc.boolean(),
  before: fc.nat(3),
  writes: fc.array(fc.record({ flush: fc.boolean() }), { minLength: 0, maxLength: 4 }),
  observe: fc.nat(4),
});

describe('expose settlement', () => {
  it('a mutation waiting on any revision it wrote settles, and the state shows the result', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ resolver, warm, before, writes, observe }) => {
        const base = cell({ count: 0 });
        for (let count = 1; count <= before; count += 1) base.set({ count });
        flushStateTurn();
        const provider = expose(
          contract,
          { value: resolver === 'async' ? async () => base : () => base },
          {
            mutations: {
              async write(context) {
                const revisions: Revision[] = [revisionOf(base)];
                for (const step of writes) {
                  revisions.push(base.set({ count: peek(base).count + 1 }));
                  if (step.flush) flushStateTurn();
                }
                await context.observed('value', revisions[observe % revisions.length]!);
                return ok<void>();
              },
            },
          }
        );
        const lease = warm ? provider.acquireState({ id: 'one' }, 'value') : undefined;
        const source = lease ? await lease.ready() : undefined;
        const result = provider.runMutation('write', {
          key: { id: 'one' },
          input: { by: 1 },
          mutationId: 'm',
        });
        let completed = false;
        void result.then(
          () => (completed = true),
          () => {}
        );
        try {
          await settleAsync(30);
          if (!completed) throw new Error('the mutation never settled');
          const settled = await result;
          if (!settled.success) throw new Error('the mutation failed');
          // Warm or cold, the exposed state must now show the cell: a cold mutation's record is
          // acquired here, after the fact, and read like any client would.
          const after = source ? undefined : provider.acquireState({ id: 'one' }, 'value');
          try {
            const reader = source ?? (await after!.ready());
            const shown = (await reader.snapshot()).data as { count: number };
            const want = peek(base).count;
            if (shown.count !== want) {
              throw new Error(
                `${warm ? 'warm' : 'cold'} state shows ${shown.count}, cell has ${want}`
              );
            }
          } finally {
            await after?.release();
          }
        } finally {
          await lease?.release();
          await provider.dispose();
          await result.catch(() => {});
        }
      })
    );
  });
});
