import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { FakePtyProcess, FakePtySpawner } from '#services/pty/testing';
import { PtyCreateCancelledError, PtyRegistry } from './pty-registry';
import type { PtySpawnSpec } from './types';

const spec: PtySpawnSpec = {
  invocation: { kind: 'argv', executable: 'claude', argv: ['auth', 'login'] },
  cwd: '/tmp',
  env: { PATH: '/bin' },
  cols: 120,
  rows: 30,
};

describe('PtyRegistry', () => {
  it('spawns a session and streams output into a LiveLogSource', async () => {
    const spawner = new FakePtySpawner();
    const registry = new PtyRegistry(spawner);

    const session = await registry.create('auth:claude', spec);
    spawner.processes[0]!.emitData('hello');
    spawner.processes[0]!.emitData(' world');

    expect(spawner.specs).toEqual([spec]);
    expect(registry.get('auth:claude')).toBe(session);
    expect(registry.getLog('auth:claude')?.snapshot().data.text).toBe('hello world');
  });

  it('forwards input, resize, and kill to the process', async () => {
    const spawner = new FakePtySpawner();
    const registry = new PtyRegistry(spawner);

    await registry.create('auth:claude', spec);
    registry.write('auth:claude', 'abc');
    registry.resize('auth:claude', 80, 24);
    registry.kill('auth:claude');

    expect(spawner.processes[0]!.writes).toEqual(['abc']);
    expect(spawner.processes[0]!.resizes).toEqual([{ cols: 80, rows: 24 }]);
    expect(spawner.processes[0]!.killCount).toBeGreaterThan(0);
  });

  it('tracks exit status and notifies registry changes', async () => {
    const spawner = new FakePtySpawner();
    const onSessionChanged = vi.fn();
    const registry = new PtyRegistry(spawner, { onSessionChanged });

    const session = await registry.create('auth:claude', spec);
    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });

    expect(session.exitStatus).toEqual({ exitCode: 0, signal: null });
    expect(onSessionChanged).toHaveBeenLastCalledWith('auth:claude', session);
  });

  it('replaces an existing session by default', async () => {
    const spawner = new FakePtySpawner();
    const registry = new PtyRegistry(spawner);

    await registry.create('auth:claude', spec);
    await registry.create('auth:claude', {
      ...spec,
      invocation: { kind: 'argv', executable: 'claude', argv: [] },
    });

    expect(spawner.processes[0]!.killCount).toBeGreaterThan(0);
    expect(spawner.processes).toHaveLength(2);
    expect(registry.get('auth:claude')?.spec.invocation).toEqual({
      kind: 'argv',
      executable: 'claude',
      argv: [],
    });
  });

  it('ignores a delayed exit from a replaced session', async () => {
    const spawner = new FakePtySpawner({ exitOnKill: false });
    const onSessionChanged = vi.fn();
    const registry = new PtyRegistry(spawner, { onSessionChanged });

    const retired = await registry.create('auth:claude', spec);
    const current = await registry.create('auth:claude', spec);
    onSessionChanged.mockClear();

    spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });

    expect(registry.get('auth:claude')).toBe(current);
    expect(retired.exitStatus).toBeNull();
    expect(onSessionChanged).not.toHaveBeenCalled();
  });

  it('kills the process of a create superseded by an overlapping create for the same key', async () => {
    const spawner = new FakePtySpawner({ exitOnKill: false });
    const onSessionChanged = vi.fn();
    const registry = new PtyRegistry(spawner, { onSessionChanged });
    const onExit = vi.fn();

    const first = registry.create('auth:claude', spec, { onExit });
    const second = await registry.create('auth:claude', spec);
    await expect(first).rejects.toThrow(/replaced or disposed while it was starting/);
    onSessionChanged.mockClear();

    expect(spawner.processes[0]!.killCount).toBe(1);
    spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });

    expect(registry.get('auth:claude')).toBe(second);
    expect(spawner.processes[1]!.killCount).toBe(0);
    expect(onExit).not.toHaveBeenCalled();
    expect(onSessionChanged).not.toHaveBeenCalled();
  });

  it('keeps the newest create registered when an older one resolves last', async () => {
    const releaseOlder = deferred<void>();
    const older = new FakePtyProcess(101, { exitOnKill: false });
    const newer = new FakePtyProcess(102, { exitOnKill: false });
    let calls = 0;
    const registry = new PtyRegistry({
      spawn: async () => {
        calls += 1;
        if (calls === 1) {
          await releaseOlder.promise;
          return older;
        }
        return newer;
      },
    });
    const onOlderExit = vi.fn();

    const createOlder = registry.create('session-1', spec, { onExit: onOlderExit });
    const newerSession = await registry.create('session-1', spec);
    releaseOlder.resolve();
    await expect(createOlder).rejects.toThrow(/replaced or disposed/);
    older.emitExit({ exitCode: 1, signal: null });

    expect(registry.get('session-1')).toBe(newerSession);
    expect(newer.killCount).toBe(0);
    expect(older.killCount).toBe(1);
    expect(onOlderExit).not.toHaveBeenCalled();
  });

  it('does not register a create disposed while it was spawning', async () => {
    const release = deferred<void>();
    const proc = new FakePtyProcess(101, { exitOnKill: false });
    const onSessionChanged = vi.fn();
    const registry = new PtyRegistry(
      {
        spawn: async () => {
          await release.promise;
          return proc;
        },
      },
      { onSessionChanged }
    );
    const onProcess = vi.fn();

    const create = registry.create('session-1', spec, { onProcess });
    registry.dispose('session-1');
    release.resolve();
    await expect(create).rejects.toThrow(/replaced or disposed/);

    expect(registry.get('session-1')).toBeUndefined();
    expect(proc.killCount).toBe(1);
    expect(onProcess).not.toHaveBeenCalled();
    expect(onSessionChanged).not.toHaveBeenCalled();
  });

  it('records why a pending create was cancelled at the cancellation site', async () => {
    async function reasonFor(cancel: (registry: PtyRegistry) => void | Promise<void>) {
      const release = deferred<void>();
      const proc = new FakePtyProcess(101, { exitOnKill: false });
      const registry = new PtyRegistry({
        spawn: async () => {
          await release.promise;
          return proc;
        },
      });
      const create = registry.create('session-1', spec);
      const settled = create.catch((error: unknown) => error);
      await cancel(registry);
      release.resolve();
      const error = await settled;
      expect(error).toBeInstanceOf(PtyCreateCancelledError);
      return (error as PtyCreateCancelledError).reason;
    }

    await expect(
      reasonFor((registry) => {
        registry.dispose('session-1');
      })
    ).resolves.toBe('disposed');
    await expect(reasonFor((registry) => registry.killAll())).resolves.toBe('disposed');
    await expect(
      reasonFor(async (registry) => {
        // The replacing create spawns through the same gated spawner; just issue it so it
        // claims the key, then let both spawns settle.
        void registry.create('session-1', spec).catch(() => undefined);
      })
    ).resolves.toBe('replaced');
    // First cause wins: a killAll after the replacement must not rewrite it as disposed.
    await expect(
      reasonFor(async (registry) => {
        void registry.create('session-1', spec).catch(() => undefined);
        registry.killAll();
      })
    ).resolves.toBe('replaced');
  });

  it('refuses an overlapping create without replace while the first is still spawning', async () => {
    const release = deferred<void>();
    const spawner = new FakePtySpawner();
    const registry = new PtyRegistry({
      spawn: async (s) => {
        await release.promise;
        return spawner.spawn(s);
      },
    });

    const first = registry.create('login', spec, { replaceExisting: false });
    await expect(registry.create('login', spec, { replaceExisting: false })).rejects.toThrow(
      /already exists/
    );
    release.resolve();
    const session = await first;

    expect(registry.get('login')).toBe(session);
    expect(spawner.processes).toHaveLength(1);
  });

  it('keeps the cancellation reason when a cancelled spawn rejects', async () => {
    const spawn = deferred<FakePtyProcess>();
    const registry = new PtyRegistry({ spawn: () => spawn.promise });
    const created = registry.create('session-1', spec);
    registry.killAll();
    spawn.reject(new Error('spawn failed'));

    await expect(created).rejects.toMatchObject({
      name: 'PtyCreateCancelledError',
      reason: 'disposed',
    });
    expect(registry.get('session-1')).toBeUndefined();
  });

  it('lets a create from the disposal notification replace the pending create', async () => {
    const spawner = new FakePtySpawner();
    let newest: ReturnType<PtyRegistry['create']> | undefined;
    const registry = new PtyRegistry(spawner, {
      onSessionChanged: (key, session) => {
        if (!session) newest = registry.create(key, spec);
      },
    });
    await registry.create('session-1', spec);

    await expect(registry.create('session-1', spec)).rejects.toMatchObject({
      reason: 'replaced',
    });
    expect(newest).toBeDefined();
    expect(registry.get('session-1')).toBe(await newest);
    expect(spawner.processes).toHaveLength(2);
  });

  it('does not report an exit emitted synchronously while disposing', async () => {
    const spawner = new FakePtySpawner();
    const onSessionChanged = vi.fn();
    const registry = new PtyRegistry(spawner, { onSessionChanged });
    await registry.create('auth:claude', spec);
    onSessionChanged.mockClear();

    registry.dispose('auth:claude');

    expect(onSessionChanged).toHaveBeenCalledExactlyOnceWith('auth:claude', null);
  });

  it('reports nothing for a session disposed from its own exit callback', async () => {
    const spawner = new FakePtySpawner({ exitOnKill: false });
    const events: Array<{ key: string; registered: boolean; isNull: boolean }> = [];
    const registry = new PtyRegistry(spawner, {
      onSessionChanged: (key, session) => {
        events.push({
          key,
          registered: session !== null && registry.get(key) === session,
          isNull: session === null,
        });
      },
    });

    await registry.create('k1', spec, {
      onExit: () => {
        registry.dispose('k1');
      },
    });
    events.length = 0;

    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });

    // Expected: only the dispose notification (isNull: true); never an unregistered session after dispose.
    expect(events).toEqual([{ key: 'k1', registered: false, isNull: true }]);
  });
});
