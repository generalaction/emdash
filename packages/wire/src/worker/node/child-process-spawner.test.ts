import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createScope } from '@emdash/shared/concurrency';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessExit, WorkerProcess } from '../types';
import { childProcessSpawner } from './child-process-spawner';

/**
 * A worker that dies must not take its host down (#3442): sending to a child whose IPC
 * channel closed used to emit an unhandled ERR_IPC_CHANNEL_CLOSED 'error' and exit the
 * workspace server. Vitest fails the test on any unhandled error.
 */
describe('childProcessSpawner', () => {
  let dir: string;
  let entry: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'emdash-spawner-'));
    entry = path.join(dir, 'worker.mjs');
    await writeFile(
      entry,
      "process.on('message', (message) => {\n" +
        "  if (message === 'exit') process.exit(3);\n" +
        "  if (message === 'disconnect') process.disconnect();\n" +
        '});\n' +
        'setInterval(() => {}, 1 << 30);\n'
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps the host alive when a worker dies while messages are sent to it', async () => {
    const child = await childProcessSpawner().spawn({ entry }, createScope());
    const exited = waitForExit(child);
    const failures: unknown[] = [];
    const send = (message: unknown) => {
      try {
        child.send(message);
      } catch (error) {
        failures.push(error);
      }
    };

    // The worker exits on its own; keep sending through its death.
    send('exit');
    for (let index = 0; index < 50; index += 1) {
      send({ index });
      await new Promise((resolve) => setImmediate(resolve));
    }
    await expect(exited).resolves.toEqual({ code: 3, signal: null });

    send({ after: 'exit' });
    expect(failures.at(-1)).toMatchObject({ code: 'DISCONNECTED' });
  });

  it('keeps the host alive when a worker is killed between sends', async () => {
    const child = await childProcessSpawner().spawn({ entry }, createScope());
    const exited = waitForExit(child);
    child.send({ first: true });
    child.kill();
    for (let index = 0; index < 20; index += 1) {
      try {
        child.send({ index });
      } catch (error) {
        expect(error).toMatchObject({ code: 'DISCONNECTED' });
      }
    }
    await expect(exited).resolves.toEqual({ code: null, signal: 'SIGKILL' });
  });
});

describe('childProcessSpawner output', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'emdash-spawner-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps a character that a worker writes in two chunks whole', async () => {
    const entry = path.join(dir, 'worker.mjs');
    await writeFile(
      entry,
      "const euro = Buffer.from('\u20ac');\n" +
        "process.on('message', (stream) => {\n" +
        '  process[stream].write(euro.subarray(0, 1));\n' +
        '  setTimeout(() => process[stream].write(euro.subarray(1)), 100);\n' +
        '});\n'
    );
    const child = await childProcessSpawner().spawn({ entry }, createScope());
    const exited = waitForExit(child);
    const output = { stdout: '', stderr: '' };
    const unsubscribe = child.onStdio((stream, chunk) => (output[stream] += chunk));
    // A second subscriber gets the same text, and leaving it does not end the first one.
    const second: string[] = [];
    const unsubscribeSecond = child.onStdio((_stream, chunk) => second.push(chunk));

    child.send('stdout');
    await vi.waitFor(() => expect(output.stdout).toBe('\u20ac'), { timeout: 5_000 });
    expect(second.join('')).toBe('\u20ac');
    unsubscribeSecond();
    child.send('stderr');
    await vi.waitFor(() => expect(output.stderr).toBe('\u20ac'), { timeout: 5_000 });
    expect(second.join('')).toBe('\u20ac');

    unsubscribe();
    child.kill();
    await exited;
  });
});

describe('childProcessSpawner failure paths', () => {
  let dir: string;
  let entry: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'emdash-spawner-'));
    entry = path.join(dir, 'worker.mjs');
    await writeFile(
      entry,
      "process.on('message', (message) => { if (message === 'disconnect') process.disconnect(); });\n" +
        'setInterval(() => {}, 1 << 30);\n'
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('kills a worker whose IPC channel closes while the process stays alive', async () => {
    const child = await childProcessSpawner().spawn({ entry }, createScope());
    const exited = waitForExit(child);

    // The worker drops its channel and keeps running: it can never answer again.
    child.send('disconnect');

    await expect(exited).resolves.toEqual({ code: null, signal: 'SIGKILL' });
    expect(() => child.send({ after: 'disconnect' })).toThrow(
      expect.objectContaining({ code: 'DISCONNECTED' })
    );
  });

  it('rejects at once with the real error when the process cannot be spawned', async () => {
    await expect(
      childProcessSpawner().spawn({ entry, cwd: path.join(dir, 'missing') }, createScope())
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

function waitForExit(child: WorkerProcess): Promise<ProcessExit> {
  return new Promise((resolve) => child.onExit(resolve));
}
