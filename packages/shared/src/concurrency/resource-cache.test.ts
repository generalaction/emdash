import { describe, expect, it, vi } from 'vitest';
import { createManualClock, deferred } from '../testing';
import { acquireResourceAsResult, createResourceCache } from './resource-cache';
import type { Scope } from './scope';

describe('createResourceCache', () => {
  it('shares one in-flight creation for the same key', async () => {
    const cleanup = vi.fn();
    const create = vi.fn(async (key: string, scope: Scope) => {
      scope.add(cleanup);
      return { key };
    });
    const cache = createResourceCache({ key: (key: string) => key, create });

    const first = cache.acquire('same');
    const second = cache.acquire('same');
    const firstValue = await first.ready();
    const secondValue = await second.ready();

    expect(create).toHaveBeenCalledTimes(1);
    expect(secondValue).toBe(firstValue);
    await first.release();
    expect(cleanup).not.toHaveBeenCalled();
    await second.release();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('cancels in-flight creation when its final lease is released', async () => {
    const started = deferred<void>();
    const stopped = deferred<void>();
    const onError = vi.fn();
    const cache = createResourceCache({
      key: (key: string) => key,
      onError,
      cancelPendingOnRelease: true,
      create: async (_key: string, scope: Scope) => {
        started.resolve();
        await new Promise<never>((_resolve, reject) => {
          const onAbort = (): void => {
            stopped.resolve();
            reject(scope.signal.reason);
          };
          scope.signal.addEventListener('abort', onAbort, { once: true });
        });
      },
    });

    const lease = cache.acquire('pending');
    const ready = lease.ready();
    await started.promise;
    await lease.release();

    await stopped.promise;
    await expect(ready).rejects.toThrow();
    expect(cache.peek('pending')).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
    await cache.dispose();
  });

  it('retains in-flight creation by default when its final lease is released', async () => {
    const creation = deferred<{ key: string }>();
    const create = vi.fn(() => creation.promise);
    const cache = createResourceCache({ key: (key: string) => key, create });
    const released = cache.acquire('pending');
    const releasedReady = released.ready();
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    await released.release();

    const replacement = cache.acquire('pending');
    creation.resolve({ key: 'pending' });

    await expect(replacement.ready()).resolves.toBe(await releasedReady);
    expect(create).toHaveBeenCalledOnce();
    await replacement.release();
    await cache.dispose();
  });

  it('registers the idle-timer cleanup once per entry regardless of release cycles', async () => {
    const clock = createManualClock();
    // Counts scope.add() calls made after entry creation; the idle-timer cleanup
    // must be registered once at creation, not once per release cycle.
    let addCallsAfterCreate = 0;
    const cache = createResourceCache({
      key: (key: string) => key,
      idleTtlMs: 1_000,
      clock,
      create: (key: string, scope: Scope) => {
        const originalAdd = scope.add.bind(scope);
        (scope as { add: Scope['add'] }).add = (cleanup) => {
          addCallsAfterCreate += 1;
          originalAdd(cleanup);
        };
        return { key };
      },
    });

    for (let cycle = 0; cycle < 5; cycle += 1) {
      const lease = cache.acquire('same');
      await lease.ready();
      await lease.release();
      await clock.advanceBy(500);
    }

    expect(addCallsAfterCreate).toBe(0);
    expect(cache.peek('same')).toBeDefined();

    // The entry still disposes when the idle window finally elapses.
    await clock.advanceBy(1_000);
    await vi.waitFor(() => expect(cache.peek('same')).toBeUndefined());

    await cache.dispose();
  });

  it('refuses new and unfinished leases once disposal starts and cleans up each entry once', async () => {
    const cleanup = vi.fn();
    const started = deferred<void>();
    const slow = deferred<string>();
    const cache = createResourceCache({
      key: (key: string) => key,
      create: (key: string, scope: Scope) => {
        scope.add(cleanup);
        if (key !== 'slow') return key;
        started.resolve();
        return slow.promise;
      },
    });
    await cache.acquire('held').ready();
    const unfinished = cache.acquire('slow').ready();
    await started.promise;

    const disposal = cache.dispose();
    await expect(cache.acquire('late').ready()).rejects.toThrow('ResourceCache is disposed');
    slow.resolve('slow');
    await expect(unfinished).rejects.toThrow();
    await Promise.all([disposal, cache.dispose()]);

    expect(cache.peek('held')).toBeUndefined();
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('maps expected acquire errors to err results', async () => {
    const expected = { type: 'test-error', message: 'boom' } as const;
    const cache = createResourceCache({
      key: (key: string) => key,
      create: async () => {
        throw expected;
      },
    });

    const result = await acquireResourceAsResult(cache, 'same', isTestError);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBe(expected);
  });

  it('awaits chained entry disposals before attaching a queued acquire', async () => {
    const firstDisposeGate = deferred<void>();
    let generation = 0;
    let firstScope: Scope | undefined;

    const cache = createResourceCache({
      key: (key: string) => key,
      create: (_key: string, scope: Scope) => {
        generation += 1;
        const currentGen = generation;
        if (currentGen === 1) {
          firstScope = scope;
          scope.add(() => firstDisposeGate.promise);
        }
        return { generation: currentGen, scope };
      },
    });

    const lease1 = cache.acquire('k');
    await expect(lease1.ready()).resolves.toMatchObject({ generation: 1 });

    // Start async disposal of entry 1 and queue lease3 behind it.
    const release1 = lease1.release();
    const lease3 = cache.acquire('k');

    // As soon as entry 1's scope finishes disposing (and its finally handler deletes
    // entry 1 from the map), create entry 2 and immediately invalidate it before
    // lease3 resumes from awaiting entry 1's disposal.
    let lease2: ReturnType<typeof cache.acquire> | undefined;
    let invalidate2: Promise<void> | undefined;
    const chainedRace = firstScope!.dispose().then(() => {
      lease2 = cache.acquire('k');
      lease2.ready().catch(() => {});
      invalidate2 = cache.invalidate('k');
    });

    firstDisposeGate.resolve();
    await release1;
    await chainedRace;
    await invalidate2;

    await expect(lease2!.ready()).rejects.toThrow();
    const value3 = await lease3.ready();
    expect(value3.generation).toBe(2);
    expect(value3.scope.disposed).toBe(false);
    await lease2?.release();
    await lease3.release();
    await cache.dispose();
  });
});

type TestError = { type: 'test-error'; message: string };

function isTestError(error: unknown): error is TestError {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { type?: unknown }).type === 'test-error'
  );
}
