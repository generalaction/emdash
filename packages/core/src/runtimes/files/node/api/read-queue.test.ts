import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { createConcurrencyLimiter } from '@emdash/shared/concurrency';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { filesContract } from '#runtimes/files/api';
import { FilesRuntime } from '#runtimes/files/node/files-runtime';
import { runtimeRoot } from '#runtimes/files/node/testing/paths';
import type { IWatchService } from '#services/fs-watch/api';
import { createFilesProcedures } from './procedures';

/**
 * File reads queue behind a fixed number of slots, in order, and a queued read is dropped
 * when its request is cancelled or its client goes away (#3442: 37,000 files open at once).
 *
 * Every read that gets a slot parks at a gate the test opens, and the test waits on promises
 * that settle when a read reaches the queue or gets a slot. What runs when is decided by the
 * test alone, never by how many event-loop turns a read's file I/O takes.
 */
describe('files read queue', () => {
  let root: string;
  let runtime: FilesRuntime;
  /** One gate per read that got a slot, in the order the slots were granted. */
  let gates: Deferred<void>[];
  /** Settles when the nth read reaches the read limiter. */
  let queued: Arrivals;
  /** Settles when the nth read gets a slot. */
  let slotted: Arrivals;
  /** The limiter's promise for the nth read: rejects without running if it is dropped. */
  let runs: Promise<unknown>[];
  let signals: AbortSignal[];
  let events: string[];
  let active: number;
  let maxActive: number;
  let pending: Promise<unknown>[];
  let releasing: boolean;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-read-queue-')));
    for (const name of ['a', 'b', 'c']) await writeFile(path.join(root, `${name}.txt`), name);
    gates = [];
    queued = arrivals();
    slotted = arrivals();
    runs = [];
    signals = [];
    events = [];
    active = 0;
    maxActive = 0;
    pending = [];
    releasing = false;
    const slots = createConcurrencyLimiter(2);
    runtime = new FilesRuntime({
      watcher: noopWatcher(),
      idleTtlMs: 0,
      readLimiter: {
        run: (signal, operation) => {
          signals.push(signal);
          const run = slots.run(signal, async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            const gate = deferred<void>();
            // A read that gets a slot during teardown must not park.
            if (releasing) gate.resolve();
            events.push(`slot ${gates.length}`);
            gates.push(gate);
            slotted.arrive();
            try {
              await gate.promise;
              return await operation();
            } finally {
              active -= 1;
            }
          });
          runs.push(run);
          track(run);
          queued.arrive();
          return run;
        },
      },
    });
  });

  afterEach(async () => {
    // Open every gate, including any a read gets from here on, then settle every read.
    releasing = true;
    gates.forEach((gate) => gate.resolve());
    await Promise.allSettled(pending);
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const file = (name: string) => ({ path: runtimeRoot(path.join(root, `${name}.txt`)) });
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.push(promise.catch(() => {}));
    return promise;
  };
  const open = (index: number) => {
    events.push(`open ${index}`);
    gates[index]!.resolve();
  };

  it('runs at most the slot count at once and serves the rest in order', async () => {
    const reads = ['a', 'b', 'c'].map((name) => track(runtime.fs.readText(file(name))));
    await slotted.nth(1);
    await queued.nth(2);
    // Both slots are held until a gate opens, so the queued third read cannot have started.
    expect(gates).toHaveLength(2);

    open(0);
    await expect(reads[0]).resolves.toMatchObject(ok({ content: 'a' }));
    await slotted.nth(2);
    open(1);
    open(2);

    await expect(Promise.all(reads)).resolves.toMatchObject([
      ok({ content: 'a' }),
      ok({ content: 'b' }),
      ok({ content: 'c' }),
    ]);
    // The third read got its slot only after the first one's opened.
    expect(events).toEqual(['slot 0', 'slot 1', 'open 0', 'slot 2', 'open 1', 'open 2']);
    expect(maxActive).toBe(2);
  });

  it('queues contentEtag behind the same slots as reads', async () => {
    const reads = ['a', 'b'].map((name) => track(runtime.fs.readText(file(name))));
    await slotted.nth(1);
    const version = track(runtime.fs.contentEtag(file('c')));
    // contentEtag goes through the read limiter, and with both slots held it waits there.
    expect(signals).toHaveLength(3);
    expect(gates).toHaveLength(2);

    // Freeing a slot runs the queued contentEtag.
    open(0);
    await slotted.nth(2);
    expect(events).toEqual(['slot 0', 'slot 1', 'open 0', 'slot 2']);
    open(1);
    open(2);
    await expect(version).resolves.toMatchObject(ok({ totalSize: 1 }));
    await expect(Promise.all(reads)).resolves.toHaveLength(2);
  });

  it('drops a queued read when its request is cancelled', async () => {
    const wire = createTestWire(filesContract, createFilesProcedures(runtime) as never);
    try {
      const holding = ['a', 'b'].map((name) => track(wire.client.fs.readText(file(name))));
      await slotted.nth(1);
      const abort = new AbortController();
      const cancelled = track(wire.client.fs.readText(file('c'), { signal: abort.signal }));
      await queued.nth(2);
      abort.abort();
      await expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' });
      // The host has dropped the queued read before any slot frees up: its wait for a
      // slot rejected without running the read.
      await expect(runs[2]).rejects.toThrow();
      expect(signals[2]!.aborted).toBe(true);
      expect(gates).toHaveLength(2);

      open(0);
      open(1);
      await expect(Promise.all(holding)).resolves.toHaveLength(2);
      // The cancelled read never got a slot, so it never opened its file.
      expect(gates).toHaveLength(2);
    } finally {
      await wire.dispose();
    }
  });

  it('drops queued reads when the client goes away', async () => {
    const wire = createTestWire(filesContract, createFilesProcedures(runtime) as never);
    try {
      const reads = ['a', 'b', 'c'].map((name) => track(wire.client.fs.readText(file(name))));
      await slotted.nth(1);
      await queued.nth(2);

      wire.pair.disconnect();
      await Promise.allSettled(reads);
      // The third read was still queued when the client went away: it is dropped without
      // ever getting a slot.
      await expect(runs[2]).rejects.toThrow();
      expect(signals[2]!.aborted).toBe(true);
      open(0);
      open(1);
      await Promise.allSettled(runs);
      expect(gates).toHaveLength(2);
    } finally {
      await wire.dispose();
    }
  });
});

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Counts arrivals; `nth(n)` settles once the nth (0-based) arrival has happened. */
type Arrivals = { arrive(): void; nth(index: number): Promise<void> };

function arrivals(): Arrivals {
  const waiters: Deferred<void>[] = [];
  let count = 0;
  const at = (index: number) => (waiters[index] ??= deferred<void>());
  return {
    arrive: () => {
      at(count).resolve();
      count += 1;
    },
    nth: (index) => at(index).promise,
  };
}

function noopWatcher(): IWatchService {
  return {
    watch: () => ({ ready: async () => ok(undefined), release: async () => {} }),
    dispose: async () => {},
  };
}
