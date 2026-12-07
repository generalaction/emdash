import { deferred } from '@emdash/shared/testing';
import { reaction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { log } from '@core/primitives/logging/browser/logger';
import type { FrontendPtyConnector } from '../../api/browser/pty/pty';
import {
  HELD_INPUT_MAX_AGE_MS,
  HELD_INPUT_MAX_CHARS,
  isTerminalGeneratedInput,
  PtySession,
  REFUSED_BURST_PAUSE_MS,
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
    resizeBackend(cols: number, rows: number) {
      this.connector.resize?.(cols, rows);
    }
    dispose() {}
  },
}));

vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));

/** A session whose every attach waits until the test opens or fails it. */
function harness(
  options: PtySessionOptions = { holdInputWhileConnecting: true },
  canConnect: () => boolean = () => true
) {
  const sent: string[] = [];
  const resized: [number, number][] = [];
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
      resize: (cols, rows) => resized.push([cols, rows]),
    },
    canConnect,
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
    resized,
    settle,
    attach: () => open('resolve'),
    fail: () => open('reject'),
    type: (data: string) =>
      (session.pty as unknown as { sendInput(data: string): void }).sendInput(data),
    resize: (cols: number, rows: number) =>
      (session.pty as unknown as { resizeBackend(c: number, r: number): void }).resizeBackend(
        cols,
        rows
      ),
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

  it('never holds what the terminal generates itself: replies, focus and mouse reports', async () => {
    const generated = [
      '\x1b[?1;2c', // DA1
      '\x1b[>0;276;0c', // DA2
      '\x1b[12;40R', // cursor position
      '\x1b[0n', // status
      '\x1b[?2004;2$y', // DECRPM (also Emdash's own DECRQM replies)
      '\x1b]11;rgb:ffff/ffff/ffff\x1b\\', // OSC colour reply
      '\x1bP1$r0m\x1b\\', // DCS (DECRQSS) reply
      '\x1b[I', // focus in
      '\x1b[O', // focus out
      '\x1b[<0;10;5M', // SGR mouse press
      '\x1b[M #!', // X10 mouse report
    ];
    for (const data of generated) expect(isTerminalGeneratedInput(data)).toBe(true);
    const typed = ['echo hi', '\r', '\t', '\x03', '\x1b[A', '\x1bOA', '\x1b[1;5C', '\x1b[3~'];
    typed.push('\x1bOP', '\x1b[15~', '\x1b[200~pasted\x1b[201~', 'é');
    for (const data of typed) expect(isTerminalGeneratedInput(data)).toBe(false);

    const h = harness();
    const connecting = h.session.connect();
    h.type('echo hi');
    for (const data of generated) h.type(data);
    h.type('\r');
    await h.attach();
    await connecting;
    expect(h.sent).toEqual(['echo hi\r']);
    h.session.destroy();
  });

  it('sends no resize before the session is ready, then the latest size once', async () => {
    for (const options of [{ holdInputWhileConnecting: true }, {}]) {
      const h = harness(options);
      const connecting = h.session.connect();
      h.resize(80, 24);
      h.resize(120, 40);
      expect(h.resized).toEqual([]);
      await h.attach();
      await connecting;
      expect(h.resized).toEqual([[120, 40]]);
      h.resize(100, 30);
      expect(h.resized).toEqual([
        [120, 40],
        [100, 30],
      ]);
      h.session.destroy();
    }
  });

  it('never splices held input around keys lost while the Host was unavailable', async () => {
    let usable = true;
    let now = 1_000;
    const onInputRefused = vi.fn();
    const h = harness(
      { holdInputWhileConnecting: true, onInputRefused, now: () => now },
      () => usable
    );
    const connecting = h.session.connect();
    h.type('rm -rf ');
    usable = false;
    now += 50;
    h.type('build/');
    usable = true;
    const retry = h.session.refreshAttachment();
    now += 50;
    h.type('*\r');
    await h.attach();
    await Promise.all([connecting, retry]);
    expect(h.sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledOnce();
    expect(onInputRefused).toHaveBeenCalledWith('gap');
    // Continuous tail immediately after ready is still refused without another warning.
    now += 50;
    h.type('tail');
    expect(h.sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledOnce();
    // After a pause, fresh input flows as usual.
    now += REFUSED_BURST_PAUSE_MS;
    h.type('ls\r');
    expect(h.sent).toEqual(['ls\r']);
    h.session.destroy();
  });

  it('discards held input when a new Host generation starts while holding', async () => {
    const onInputRefused = vi.fn();
    const h = harness({ holdInputWhileConnecting: true, onInputRefused });
    const connecting = h.session.connect();
    h.type('rm -rf ');
    // The keys typed during the outage never reached the pane; the Host is back.
    const retry = h.session.refreshAttachment();
    h.type('*\r');
    await h.attach();
    await Promise.all([connecting, retry]);
    expect(h.sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledWith('gap');
    h.session.destroy();
  });

  it('sends held input before anything reacting to the session becoming ready', async () => {
    const h = harness();
    const stop = reaction(
      () => h.session.status,
      (status) => {
        if (status === 'ready') h.type('from-reaction');
      }
    );
    const connecting = h.session.connect();
    h.type('typed-first');
    await h.attach();
    await connecting;
    expect(h.sent).toEqual(['typed-first', 'from-reaction']);
    stop();
    h.session.destroy();
  });

  it('forgets a stashed size once a newer size is sent live', async () => {
    let usable = true;
    const h = harness({ holdInputWhileConnecting: true }, () => usable);
    const connecting = h.session.connect();
    await h.attach();
    await connecting;
    h.resize(80, 24);
    usable = false;
    h.resize(100, 30); // stashed while the Host is unavailable
    usable = true;
    h.resize(140, 50); // same-generation recovery: sent live
    const reattach = h.session.refreshAttachment();
    await h.attach();
    await reattach;
    expect(h.resized).toEqual([
      [80, 24],
      [140, 50],
    ]);
    h.session.destroy();
  });

  it('discards the prefix kept at a size cap when the Host reconnects while holding', async () => {
    const onInputRefused = vi.fn();
    const h = harness({ holdInputWhileConnecting: true, onInputRefused });
    const connecting = h.session.connect();
    h.type('echo ok');
    h.type('x'.repeat(HELD_INPUT_MAX_CHARS));
    expect(onInputRefused).toHaveBeenCalledWith('size');
    const retry = h.session.refreshAttachment();
    await h.attach();
    await Promise.all([connecting, retry]);
    expect(h.sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledOnce();
    h.session.destroy();
  });
});
