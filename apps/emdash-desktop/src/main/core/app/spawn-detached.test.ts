// Example tests (not a property: `spawnDetachedCommand` has two outcomes, `spawn` first or
// `error` first, so there is no input space worth generating).
//
// Guards 4401db297f (#2715): the `error` listener stayed attached to every successfully
// launched detached app, one leaked listener per "Open in …". The listeners are checked right
// after the first event, before any later `error` could fire (and so remove) a leaked
// `.once` listener.
import type * as ChildProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ child: undefined as unknown }));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>();
  return { ...original, spawn: vi.fn(() => spawned.child) };
});
vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }));
vi.mock('@main/lib/childProcessEnv', () => ({ buildExternalToolEnv: () => ({}) }));

const { spawnDetachedCommand } = await import('./utils');

class FakeChild extends EventEmitter {
  unref = vi.fn();
}

function launch(): { child: FakeChild; pending: Promise<void> } {
  const child = new FakeChild();
  spawned.child = child;
  return { child, pending: spawnDetachedCommand('/usr/bin/app', ['target']) };
}

describe('spawnDetachedCommand', () => {
  it('resolves on spawn, unrefs the child and leaves none of its listeners', async () => {
    const { child, pending } = launch();
    child.emit('spawn');
    await expect(pending).resolves.toBeUndefined();
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect({ spawn: child.listenerCount('spawn'), error: child.listenerCount('error') }).toEqual({
      spawn: 0,
      error: 0,
    });
  });

  it('rejects with the spawn error and does not unref', async () => {
    const { child, pending } = launch();
    child.emit('error', new Error('ENOENT'));
    await expect(pending).rejects.toThrow('ENOENT');
    expect(child.unref).not.toHaveBeenCalled();
    expect(child.listenerCount('error')).toBe(0);
  });
});
