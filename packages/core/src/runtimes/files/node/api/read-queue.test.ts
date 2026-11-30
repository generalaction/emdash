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
 * Every read that gets a slot parks at a gate the test opens, so what runs when is decided
 * by the test alone, never by how many turns a read takes.
 */
describe('files read queue', () => {
  let root: string;
  let runtime: FilesRuntime;
  let gates: Deferred<void>[];
  let active: number;
  let maxActive: number;
  let pending: Promise<unknown>[];
  let signals: AbortSignal[];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-read-queue-')));
    for (const name of ['a', 'b', 'c']) await writeFile(path.join(root, `${name}.txt`), name);
    gates = [];
    active = 0;
    maxActive = 0;
    pending = [];
    signals = [];
    const slots = createConcurrencyLimiter(2);
    runtime = new FilesRuntime({
      watcher: noopWatcher(),
      idleTtlMs: 0,
      readLimiter: {
        run: (signal, operation) => {
          signals.push(signal);
          return slots.run(signal, async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            const gate = deferred<void>();
            gates.push(gate);
            try {
              await gate.promise;
              return await operation();
            } finally {
              active -= 1;
            }
          });
        },
      },
    });
  });

  afterEach(async () => {
    // Open every gate and settle every read before the runtime goes away.
    for (let index = 0; index < 10; index += 1) {
      gates.forEach((gate) => gate.resolve());
      await Promise.allSettled(pending);
      await turns();
    }
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const file = (name: string) => ({ path: runtimeRoot(path.join(root, `${name}.txt`)) });
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.push(promise.catch(() => {}));
    return promise;
  };

  it('runs at most the slot count at once and serves the rest in order', async () => {
    const reads = ['a', 'b', 'c'].map((name) => track(runtime.fs.readText(file(name))));
    await until(() => gates.length === 2);
    // Both slots are held until a gate opens, so the third read cannot have started.
    await turns();
    expect(gates).toHaveLength(2);

    gates[0]!.resolve();
    await expect(reads[0]).resolves.toMatchObject(ok({ content: 'a' }));
    await until(() => gates.length === 3);
    gates[1]!.resolve();
    gates[2]!.resolve();

    await expect(Promise.all(reads)).resolves.toMatchObject([
      ok({ content: 'a' }),
      ok({ content: 'b' }),
      ok({ content: 'c' }),
    ]);
    expect(maxActive).toBe(2);
  });

  it('queues contentEtag behind the same slots as reads', async () => {
    const reads = ['a', 'b'].map((name) => track(runtime.fs.readText(file(name))));
    await until(() => gates.length === 2);
    const version = track(runtime.fs.contentEtag(file('c')));
    await turns();
    expect(gates).toHaveLength(2);

    gates[0]!.resolve();
    await until(() => gates.length === 3);
    gates.forEach((gate) => gate.resolve());
    await expect(version).resolves.toMatchObject(ok({ totalSize: 1 }));
    await Promise.all(reads);
  });

  it('drops a queued read when its request is cancelled', async () => {
    const wire = createTestWire(filesContract, createFilesProcedures(runtime) as never);
    try {
      const holding = ['a', 'b'].map((name) => track(wire.client.fs.readText(file(name))));
      await until(() => gates.length === 2);
      const abort = new AbortController();
      const cancelled = track(wire.client.fs.readText(file('c'), { signal: abort.signal }));
      await until(() => signals.length === 3);
      abort.abort();
      await expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED' });
      // The host has dropped the queued read before any slot frees up.
      await until(() => signals[2]!.aborted);

      gates.forEach((gate) => gate.resolve());
      await expect(Promise.all(holding)).resolves.toHaveLength(2);
      await turns();
      // The cancelled read never got a slot, so it never opened its file.
      expect(gates).toHaveLength(2);
    } finally {
      await wire.dispose();
    }
  });

  it('drops queued reads when the client goes away', async () => {
    const wire = createTestWire(filesContract, createFilesProcedures(runtime) as never);
    const reads = ['a', 'b', 'c'].map((name) => track(wire.client.fs.readText(file(name))));
    await until(() => gates.length === 2);

    await until(() => signals.length === 3);
    wire.pair.disconnect();
    await Promise.allSettled(reads);
    await until(() => signals[2]!.aborted);
    gates.forEach((gate) => gate.resolve());
    await turns();

    // The third read was still queued when the client went away: it never started.
    expect(gates).toHaveLength(2);
    await wire.dispose();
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

async function turns(count = 20): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Waits for a condition the test has already made inevitable; fails if it never holds. */
async function until(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 1000 && !predicate(); index += 1) await turns(1);
  expect(predicate()).toBe(true);
}

function noopWatcher(): IWatchService {
  return {
    watch: () => ({ ready: async () => ok(undefined), release: async () => {} }),
    dispose: async () => {},
  };
}
