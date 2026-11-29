import { deferred } from '@emdash/shared/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '@core/primitives/logging/browser/logger';
import type { FrontendPtyConnector } from '../../api/browser/pty/pty';
import {
  HELD_INPUT_MAX_AGE_MS,
  HELD_INPUT_MAX_CHARS,
  PtySession,
  type PtySessionOptions,
} from '../../api/browser/pty/pty-session';

vi.mock('../../api/browser/pty/pty', () => ({
  FrontendPty: class {
    readonly terminal = {};
    constructor(
      _id: string,
      _theme: unknown,
      _file: unknown,
      _external: unknown,
      readonly connector: FrontendPtyConnector
    ) {}
    async connect() {
      await this.connector.connect(this.terminal as never);
    }
    sendInput(data: string) {
      this.connector.sendInput?.(data);
    }
    dispose() {}
  },
}));

vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));

/** A session whose every attach waits until the test opens or fails it. */
function harness(options: PtySessionOptions = { holdInputWhileConnecting: true }) {
  const sent: string[] = [];
  const gates: ReturnType<typeof deferred<void>>[] = [];
  const session = new PtySession(
    'terminal-1',
    undefined,
    undefined,
    undefined,
    {
      connect: async () => {
        const gate = deferred<void>();
        gates.push(gate);
        await gate.promise;
        return () => {};
      },
      sendInput: (data) => sent.push(data),
    },
    () => true,
    options
  );
  const settle = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  const open = async (outcome: 'resolve' | 'reject') => {
    await settle();
    const gate = gates.shift();
    if (!gate) throw new Error('the session is not attaching');
    if (outcome === 'resolve') gate.resolve();
    else gate.reject(new Error('attach failed'));
    await settle();
  };
  return {
    session,
    sent,
    settle,
    attach: () => open('resolve'),
    fail: () => open('reject'),
    type: (data: string) =>
      (session.pty as unknown as { sendInput(data: string): void }).sendInput(data),
  };
}

describe('terminal type-ahead while the session starts or re-attaches (#3459)', () => {
  beforeEach(() => vi.mocked(log.warn).mockClear());

  it('shows the terminal while starting and sends what was typed once, in order', async () => {
    const h = harness();
    const connecting = h.session.connect();
    expect(h.session.status).toBe('connecting');
    expect(h.session.showsTerminal).toBe(true);
    for (const key of ['ls', '\t', '\x1b[A', '\x03', '\r']) h.type(key);
    expect(h.sent).toEqual([]);

    await h.attach();
    await connecting;
    expect(h.sent).toEqual(['ls\t\x1b[A\x03\r']);
    h.type('x');
    expect(h.sent).toEqual(['ls\t\x1b[A\x03\r', 'x']);
    expect(log.warn).not.toHaveBeenCalled();
    h.session.destroy();
  });

  it('sends what was typed while re-attaching', async () => {
    const h = harness();
    const connecting = h.session.connect();
    await h.attach();
    await connecting;
    const reattach = h.session.refreshAttachment();
    expect(h.session.showsTerminal).toBe(true);
    h.type('git status\r');
    await h.attach();
    await reattach;
    expect(h.sent).toEqual(['git status\r']);
    h.session.destroy();
  });

  it('drops input while connecting when holding is off, as agent panes do', async () => {
    const h = harness({});
    const connecting = h.session.connect();
    h.type('1\r');
    await h.attach();
    await connecting;
    expect(h.sent).toEqual([]);
    h.type('a');
    expect(log.warn).toHaveBeenCalledWith(
      'PtySession: dropped input while the session was unavailable',
      expect.objectContaining({ droppedChunks: 1, droppedChars: 2 })
    );
    h.session.destroy();
  });

  it('refuses input past the size cap until ready, once, and still sends what came before', async () => {
    const onInputRefused = vi.fn();
    const h = harness({ holdInputWhileConnecting: true, onInputRefused });
    void h.session.connect();
    h.type('echo ok');
    h.type('x'.repeat(HELD_INPUT_MAX_CHARS));
    h.type(' more');
    expect(onInputRefused).toHaveBeenCalledOnce();
    expect(onInputRefused).toHaveBeenCalledWith('size');
    await h.attach();
    expect(h.sent).toEqual(['echo ok']);
    h.type('!');
    expect(log.warn).toHaveBeenCalledWith(
      'PtySession: dropped input while the session was unavailable',
      expect.objectContaining({ droppedChunks: 2, droppedChars: HELD_INPUT_MAX_CHARS + 5 })
    );
    h.session.destroy();
  });

  it('does not replay input typed more than the age cap before the session is ready', async () => {
    let now = 0;
    const onInputRefused = vi.fn();
    const h = harness({ holdInputWhileConnecting: true, onInputRefused, now: () => now });
    void h.session.connect();
    h.type('make\r');
    now = HELD_INPUT_MAX_AGE_MS + 1;
    await h.attach();
    expect(h.sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledWith('age');
    h.session.destroy();
  });

  it('refuses keys once the held input is too old, rather than keeping a fresh tail', async () => {
    let now = 0;
    const onInputRefused = vi.fn();
    const h = harness({ holdInputWhileConnecting: true, onInputRefused, now: () => now });
    void h.session.connect();
    h.type('cd /tmp');
    now = HELD_INPUT_MAX_AGE_MS + 1;
    h.type(' && rm -rf *\r');
    expect(onInputRefused).toHaveBeenCalledOnce();
    await h.attach();
    expect(h.sent).toEqual([]);
    h.session.destroy();
  });

  it('discards held input when the start fails, and a retry sends none of it', async () => {
    const h = harness();
    const first = h.session.connect().catch(() => {});
    h.type('secret\r');
    await h.fail();
    await first;
    expect(h.session.status).toBe('disconnected');

    const retry = h.session.connect();
    await h.attach();
    await retry;
    expect(h.sent).toEqual([]);
    h.type('a');
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('secret');
    h.session.destroy();
  });

  it('never sends held input after the terminal is closed', async () => {
    const h = harness();
    void h.session.connect();
    h.type('rm -rf build\r');
    await h.settle();
    h.session.discardHeldInput();
    h.session.destroy();
    await h.attach();
    expect(h.sent).toEqual([]);
  });
});
