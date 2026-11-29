import { describe, expect, it, vi } from 'vitest';
import { FakePtySpawner } from '#services/pty/testing';
import { PtyRegistry } from './pty-registry';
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

  it('disposes a session overwritten by an overlapping create for the same key', async () => {
    const spawner = new FakePtySpawner({ exitOnKill: false });
    const onSessionChanged = vi.fn();
    const registry = new PtyRegistry(spawner, { onSessionChanged });
    const onExit = vi.fn();

    const [first, second] = await Promise.all([
      registry.create('auth:claude', spec, { onExit }),
      registry.create('auth:claude', spec),
    ]);
    onSessionChanged.mockClear();

    expect(spawner.processes[0]!.killCount).toBe(1);
    spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });

    expect(registry.get('auth:claude')).toBe(second);
    expect(first.exitStatus).toBeNull();
    expect(onExit).not.toHaveBeenCalled();
    expect(onSessionChanged).not.toHaveBeenCalled();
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
});
