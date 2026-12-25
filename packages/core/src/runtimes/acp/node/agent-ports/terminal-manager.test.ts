import { describe, it, expect } from 'vitest';
import {
  FakeAcpProcessHost,
  FakeAcpTerminalProcess,
  createRecordingListener,
} from '#runtimes/acp/node/acp-test-support';
import { AgentTerminalManager } from './terminal-manager';

function makeManager() {
  const host = new FakeAcpProcessHost();
  const recording = createRecordingListener();
  const manager = new AgentTerminalManager(host, recording.listener);
  return { host, recording, manager };
}

async function createTerminal(
  manager: AgentTerminalManager,
  host: FakeAcpProcessHost,
  conversationId: string,
  command = 'echo',
  proc?: FakeAcpTerminalProcess,
  outputByteLimit?: number
): Promise<string> {
  if (proc) host.nextTerminal = proc;
  return manager.create(conversationId, {
    command: { kind: 'argv', command, args: [] },
    env: {},
    cwd: '/tmp',
    ...(outputByteLimit === undefined ? {} : { outputByteLimit }),
  });
}

describe('AgentTerminalManager.supportsTerminals()', () => {
  it('returns true when host.spawnTerminal is present', () => {
    const { manager } = makeManager();
    expect(manager.supportsTerminals()).toBe(true);
  });

  it('returns false when host.spawnTerminal is absent', () => {
    const host = new FakeAcpProcessHost();
    const recording = createRecordingListener();
    // Remove the optional method
    (host as { spawnTerminal?: unknown }).spawnTerminal = undefined;
    const manager = new AgentTerminalManager(host, recording.listener);
    expect(manager.supportsTerminals()).toBe(false);
  });
});

describe('AgentTerminalManager.create()', () => {
  it('spawns via host and emits onTerminalCreated', async () => {
    const { host, recording, manager } = makeManager();
    const terminalId = await createTerminal(manager, host, 'conv-1', 'ls');

    expect(terminalId).toBeTypeOf('string');
    expect(recording.terminalCreated).toHaveLength(1);
    expect(recording.terminalCreated[0]).toMatchObject({
      conversationId: 'conv-1',
      terminalId,
      command: 'ls',
      cwd: '/tmp',
    });
  });

  it('throws if host does not support terminals', async () => {
    const host = new FakeAcpProcessHost();
    const recording = createRecordingListener();
    (host as { spawnTerminal?: unknown }).spawnTerminal = undefined;
    const manager = new AgentTerminalManager(host, recording.listener);

    await expect(
      manager.create('conv-1', {
        command: { kind: 'argv', command: 'ls', args: [] },
        env: {},
        cwd: '/tmp',
      })
    ).rejects.toThrow('does not support terminal spawning');
  });

  it('forwards stdout output as onTerminalOutput', async () => {
    const { host, recording, manager } = makeManager();
    const proc = new FakeAcpTerminalProcess();
    const terminalId = await createTerminal(manager, host, 'conv-1', 'cat', proc);

    proc.pushOutput('hello');
    expect(recording.terminalOutput).toHaveLength(1);
    expect(recording.terminalOutput[0]).toMatchObject({
      conversationId: 'conv-1',
      terminalId,
      chunk: 'hello',
      truncated: false,
    });
  });

  it('interleaved stderr does not corrupt split multibyte stdout', async () => {
    const { host, manager } = makeManager();
    const proc = new FakeAcpTerminalProcess();
    const terminalId = await createTerminal(manager, host, 'conv-1', 'cat', proc);

    proc.stdout.push(Buffer.from('\xe2\x82', 'hex'));
    proc.stderr.push(Buffer.from('e'));
    proc.stdout.push(Buffer.from('\xac', 'hex'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    proc.triggerExit({ exitCode: 0, signal: null });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(manager.get(terminalId)!.outputSnapshot().output).toContain('€');
    expect(manager.get(terminalId)!.outputSnapshot().output).not.toContain('\ufffd');
  });

  it('truncates a single chunk larger than the output limit', async () => {
    const { host, manager } = makeManager();
    const proc = new FakeAcpTerminalProcess();
    const terminalId = await createTerminal(manager, host, 'conv-1', 'cat', proc, 10);

    proc.pushOutput('1234567890123456789012345');

    const output = manager.get(terminalId)!.outputSnapshot();
    expect(Buffer.byteLength(output.output)).toBeLessThanOrEqual(10);
    expect(output.truncated).toBe(true);
  });

  it('emits onTerminalExit when process exits', async () => {
    const { host, recording, manager } = makeManager();
    const proc = new FakeAcpTerminalProcess();
    const terminalId = await createTerminal(manager, host, 'conv-1', 'sleep', proc);

    proc.triggerExit({ exitCode: 0, signal: null });
    expect(recording.terminalExit).toHaveLength(1);
    expect(recording.terminalExit[0]).toMatchObject({
      conversationId: 'conv-1',
      terminalId,
      exitStatus: { exitCode: 0, signal: null },
    });
  });

  it('settles terminal errors once without affecting another conversation', async () => {
    const { host, recording, manager } = makeManager();
    const failed = new FakeAcpTerminalProcess();
    const other = new FakeAcpTerminalProcess();
    const failedId = await createTerminal(manager, host, 'conv-1', 'missing', failed);
    const otherId = await createTerminal(manager, host, 'conv-2', 'echo', other);
    const terminal = manager.get(failedId)!;
    const waiting = terminal.waitForExit();

    failed.emit('error', new Error('spawn missing ENOENT'));

    await expect(waiting).resolves.toEqual({ exitCode: 1, signal: null });
    expect(terminal.outputSnapshot().output).toContain('spawn missing ENOENT');
    failed.triggerExit({ exitCode: 0, signal: null });
    expect(recording.terminalExit).toHaveLength(1);
    expect(terminal.snapshot().exitStatus).toEqual({ exitCode: 1, signal: null });
    expect(manager.get(otherId)!.snapshot().exitStatus).toBeNull();
    other.triggerExit({ exitCode: 0, signal: null });
    await expect(manager.get(otherId)!.waitForExit()).resolves.toEqual({
      exitCode: 0,
      signal: null,
    });
  });

  it('publishes creation before replaying an early process failure', async () => {
    const { host, recording, manager } = makeManager();
    const proc = new FakeAcpTerminalProcess();
    proc.onError = (callback) => {
      expect(recording.terminalCreated).toHaveLength(1);
      callback(new Error('early failure'));
    };
    proc.onExit = (callback) => callback({ exitCode: 0, signal: null });
    const id = await createTerminal(manager, host, 'conv-1', 'command', proc);
    expect(manager.get(id)!.snapshot().exitStatus).toEqual({ exitCode: 1, signal: null });
    expect(recording.terminalExit).toHaveLength(1);
  });
});

describe('AgentTerminalManager.get()', () => {
  it('returns the terminal after creation', async () => {
    const { host, manager } = makeManager();
    const terminalId = await createTerminal(manager, host, 'conv-1');
    expect(manager.get(terminalId)).toBeDefined();
  });

  it('returns undefined for unknown id', () => {
    const { manager } = makeManager();
    expect(manager.get('unknown-id')).toBeUndefined();
  });
});

describe('AgentTerminalManager listing', () => {
  it("listByConversation returns only that conversation's terminals", async () => {
    const { host, manager } = makeManager();
    await createTerminal(manager, host, 'conv-1');
    await createTerminal(manager, host, 'conv-1');
    await createTerminal(manager, host, 'conv-2');

    expect(manager.listByConversation('conv-1')).toHaveLength(2);
    expect(manager.listByConversation('conv-2')).toHaveLength(1);
    expect(manager.listByConversation('conv-unknown')).toHaveLength(0);
  });

  it('listAll returns terminals across all conversations', async () => {
    const { host, manager } = makeManager();
    await createTerminal(manager, host, 'conv-1');
    await createTerminal(manager, host, 'conv-2');

    expect(manager.listAll()).toHaveLength(2);
  });

  it('snapshots contain the right metadata', async () => {
    const { host, manager } = makeManager();
    const terminalId = await createTerminal(manager, host, 'conv-1', 'grep');

    const [snap] = manager.listByConversation('conv-1');
    expect(snap.terminalId).toBe(terminalId);
    expect(snap.command).toBe('grep');
    expect(snap.exitStatus).toBeNull();
  });
});

describe('AgentTerminalManager.release()', () => {
  it('disposes the terminal and emits onTerminalReleased', async () => {
    const { host, recording, manager } = makeManager();
    const proc = new FakeAcpTerminalProcess();
    const terminalId = await createTerminal(manager, host, 'conv-1', 'echo', proc);

    await manager.release(terminalId);

    expect(proc.killFn).toHaveBeenCalledWith('SIGTERM');
    expect(recording.terminalReleased).toHaveLength(1);
    expect(recording.terminalReleased[0]).toMatchObject({ conversationId: 'conv-1', terminalId });
    expect(manager.get(terminalId)).toBeUndefined();
    expect(manager.listByConversation('conv-1')).toHaveLength(0);
  });

  it('settles a pending waitForExit when the released process exits', async () => {
    const { host, manager } = makeManager();
    const proc = new FakeAcpTerminalProcess();
    const terminalId = await createTerminal(manager, host, 'conv-1', 'echo', proc);
    const terminal = manager.get(terminalId)!;
    const waiting = terminal.waitForExit();

    await manager.release(terminalId);
    proc.triggerExit({ exitCode: 0, signal: null });

    await expect(waiting).resolves.toEqual({ exitCode: 0, signal: null });
  });

  it('is a no-op for unknown id', async () => {
    const { recording, manager } = makeManager();
    await expect(manager.release('no-such-id')).resolves.toBeUndefined();
    expect(recording.terminalReleased).toHaveLength(0);
  });
});

describe('AgentTerminalManager.disposeConversation()', () => {
  it('disposes all terminals for a conversation and emits onTerminalReleased for each', async () => {
    const { host, recording, manager } = makeManager();
    const proc1 = new FakeAcpTerminalProcess();
    const proc2 = new FakeAcpTerminalProcess();
    await createTerminal(manager, host, 'conv-1', 'a', proc1);
    await createTerminal(manager, host, 'conv-1', 'b', proc2);
    await createTerminal(manager, host, 'conv-2', 'c');

    await manager.disposeConversation('conv-1');

    expect(proc1.killFn).toHaveBeenCalledWith('SIGTERM');
    expect(proc2.killFn).toHaveBeenCalledWith('SIGTERM');
    expect(recording.terminalReleased).toHaveLength(2);
    expect(recording.terminalReleased.every((e) => e.conversationId === 'conv-1')).toBe(true);
    expect(manager.listByConversation('conv-1')).toHaveLength(0);
    // conv-2 untouched
    expect(manager.listByConversation('conv-2')).toHaveLength(1);
    expect(manager.listAll()).toHaveLength(1);
  });

  it('is a no-op for unknown conversation', async () => {
    const { recording, manager } = makeManager();
    await expect(manager.disposeConversation('no-such-conv')).resolves.toBeUndefined();
    expect(recording.terminalReleased).toHaveLength(0);
  });
});

describe('AgentTerminalManager.killAll()', () => {
  it('disposes every terminal and emits onTerminalReleased for each', async () => {
    const { host, recording, manager } = makeManager();
    const proc1 = new FakeAcpTerminalProcess();
    const proc2 = new FakeAcpTerminalProcess();
    await createTerminal(manager, host, 'conv-1', 'a', proc1);
    await createTerminal(manager, host, 'conv-2', 'b', proc2);

    await manager.killAll();

    expect(proc1.killFn).toHaveBeenCalledWith('SIGTERM');
    expect(proc2.killFn).toHaveBeenCalledWith('SIGTERM');
    expect(recording.terminalReleased).toHaveLength(2);
    expect(manager.listAll()).toHaveLength(0);
  });

  it('leaves the manager empty after being called', async () => {
    const { host, manager } = makeManager();
    await createTerminal(manager, host, 'conv-1');
    await manager.killAll();
    await manager.killAll(); // idempotent — no throw
    expect(manager.listAll()).toHaveLength(0);
  });

  it('awaits asynchronous process-tree cleanup during shutdown', async () => {
    const { host, manager } = makeManager();
    const proc = new FakeAcpTerminalProcess();
    let finishKill: () => void = () => {};
    proc.killFn.mockReturnValue(
      new Promise<void>((resolve) => {
        finishKill = resolve;
      })
    );
    await createTerminal(manager, host, 'conv-1', 'long-running', proc);
    let settled = false;

    const shutdown = manager.killAll().then(() => {
      settled = true;
    });
    await Promise.resolve();

    expect(settled).toBe(false);
    finishKill();
    await shutdown;
    expect(settled).toBe(true);
  });
});
