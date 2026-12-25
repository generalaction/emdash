import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { log } from '@core/primitives/logging/browser/logger';
import type { FrontendPtyConnector } from '../../api/browser/pty/pty';
import {
  HELD_INPUT_MAX_AGE_MS,
  HELD_INPUT_MAX_CHARS,
  PtySession,
  REFUSED_BURST_PAUSE_MS,
} from '../../api/browser/pty/pty-session';

vi.mock('../../api/browser/pty/pty', () => ({
  FrontendPty: class {
    constructor(
      _id: string,
      _theme: unknown,
      _file: unknown,
      _external: unknown,
      readonly connector: FrontendPtyConnector
    ) {}
    connect = vi.fn(async () => {});
    sendInput(data: string) {
      this.connector.sendInput?.(data);
    }
    reportDroppedInput(data: string) {
      this.connector.dropped?.(data);
    }
    dispose() {}
  },
}));

vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));

describe('input while the session cannot send', () => {
  it('counts input dropped at the session gate and reports it once when input flows again', async () => {
    let hostReady = true;
    let now = 1_000;
    const sendInput = vi.fn();
    const session = new PtySession(
      'terminal',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput },
      () => hostReady,
      { now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as { sendInput(data: string): void };
    vi.mocked(log.warn).mockClear();

    hostReady = false;
    pty.sendInput('ab');
    now += 50;
    pty.sendInput('cde');
    expect(sendInput).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();

    hostReady = true;
    now += REFUSED_BURST_PAUSE_MS;
    pty.sendInput('f');
    expect(sendInput).toHaveBeenCalledWith('f');
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      'PtySession: dropped input while the session was unavailable',
      expect.objectContaining({ sessionId: 'terminal', droppedChunks: 2, droppedChars: 5 })
    );
    session.dispose();
  });

  it('counts keys a read-only pane discarded together with input dropped at the gate', async () => {
    let hostReady = true;
    let now = 1_000;
    const sendInput = vi.fn();
    const session = new PtySession(
      'terminal',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput },
      () => hostReady,
      { now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };
    vi.mocked(log.warn).mockClear();

    hostReady = false;
    pty.reportDroppedInput('x');
    now += 50;
    pty.reportDroppedInput('y');
    now += 50;
    pty.sendInput('z');
    hostReady = true;
    now += REFUSED_BURST_PAUSE_MS;
    pty.sendInput('!');
    expect(log.warn).toHaveBeenCalledWith(
      'PtySession: dropped input while the session was unavailable',
      expect.objectContaining({ droppedChunks: 3, droppedChars: 3 })
    );
    session.dispose();
  });

  it.each([
    { label: 'terminal (holdInputWhileConnecting)', holdInputWhileConnecting: true },
    { label: 'TUI agent (no hold)', holdInputWhileConnecting: false },
  ])(
    'refuses the tail of a typing burst across outage -> same-generation recovery until the user pauses ($label)',
    async ({ holdInputWhileConnecting }) => {
      let hostReady = true;
      let now = 1_000;
      const sendInput = vi.fn();
      const onInputRefused = vi.fn();
      const session = new PtySession(
        'session-burst',
        undefined,
        undefined,
        undefined,
        { connect: () => () => {}, sendInput },
        () => hostReady,
        { holdInputWhileConnecting, onInputRefused, now: () => now }
      );
      await session.connect();
      const pty = session.pty as unknown as {
        sendInput(data: string): void;
        reportDroppedInput(data: string): void;
      };
      vi.mocked(log.warn).mockClear();

      // Outage: pane goes read-only and refuses the prefix of the line.
      hostReady = false;
      pty.reportDroppedInput('rm ');
      now += 60;
      pty.reportDroppedInput('-rf ');
      expect(onInputRefused).toHaveBeenCalledOnce();
      expect(onInputRefused).toHaveBeenCalledWith('unavailable');

      // Recovery on same generation (including the real recovery hook): offline prefix is
      // reported on recovery, and tail keys typed mid-line are refused under their own label.
      hostReady = true;
      now += 60;
      session.resumeIfRequested();
      expect(log.warn).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledWith(
        'PtySession: dropped input while the session was unavailable',
        expect.objectContaining({
          sessionId: 'session-burst',
          droppedChunks: 2,
          droppedChars: 'rm -rf '.length,
        })
      );
      pty.sendInput('build/');
      now += 60;
      pty.sendInput('*\r');
      expect(sendInput).not.toHaveBeenCalled();
      expect(onInputRefused).toHaveBeenCalledOnce();

      // Still inside the pause window (just 1 ms short of threshold): still refused.
      now += REFUSED_BURST_PAUSE_MS - 1;
      pty.sendInput('still-tail');
      expect(sendInput).not.toHaveBeenCalled();
      expect(onInputRefused).toHaveBeenCalledOnce();

      // User pauses for the full threshold, then types a fresh command; the recovered-but-guarded
      // tail is reported once with its own accurate label.
      now += REFUSED_BURST_PAUSE_MS;
      pty.sendInput('ls\r');
      expect(sendInput.mock.calls).toEqual([['ls\r']]);
      expect(onInputRefused).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenLastCalledWith(
        'PtySession: refused remaining typing burst after outage recovery',
        expect.objectContaining({
          sessionId: 'session-burst',
          droppedChunks: 3,
          droppedChars: 'build/*\rstill-tail'.length,
        })
      );
      session.dispose();
    }
  );

  it('refuses the tail of a typing burst across outage -> new-generation re-attach (not held and not sent)', async () => {
    let hostReady = true;
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const reattachGate = deferred<void>();
    let prepareCalls = 0;
    const session = new PtySession(
      'terminal-reattach',
      async () => {
        prepareCalls += 1;
        if (prepareCalls > 1) await reattachGate.promise;
      },
      undefined,
      undefined,
      {
        connect: () => () => {},
        sendInput: (data) => sent.push(data),
      },
      () => hostReady,
      { holdInputWhileConnecting: true, onInputRefused, now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };
    vi.mocked(log.warn).mockClear();

    // Outage: prefix refused while read-only.
    hostReady = false;
    pty.reportDroppedInput('git checkout ');
    expect(onInputRefused).toHaveBeenCalledOnce();
    expect(onInputRefused).toHaveBeenCalledWith('unavailable');

    // Host returns on a new generation -> session re-attaches (connecting).
    hostReady = true;
    const reattach = session.refreshAttachment();
    await Promise.resolve();
    expect(session.status).toBe('connecting');

    // Tail typed during re-attach must NOT be held and replayed when attach finishes.
    now += 80;
    pty.sendInput('-- .');
    reattachGate.resolve();
    await reattach;
    expect(session.status).toBe('ready');
    expect(sent).toEqual([]);

    // Tail typed right after ready must still be refused until pause.
    now += 80;
    pty.sendInput('\r');
    expect(sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledOnce();

    // Pause, then fresh command succeeds.
    now += REFUSED_BURST_PAUSE_MS;
    pty.sendInput('git status\r');
    expect(sent).toEqual(['git status\r']);
    expect(onInputRefused).toHaveBeenCalledOnce();
    session.dispose();
  });

  it('delivers the first keystroke immediately after recovery when nothing was refused during the outage', async () => {
    let hostReady = true;
    const now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const session = new PtySession(
      'terminal-clean-outage',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { holdInputWhileConnecting: true, onInputRefused, now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as { sendInput(data: string): void };

    // Outage with zero user input (only a terminal-generated reply arrives while offline).
    hostReady = false;
    session.interruptHeldInput();
    pty.sendInput('\x1b[I');
    // Recovery at the exact same timestamp (0 ms pause).
    hostReady = true;
    session.resumeIfRequested();
    pty.sendInput('pwd\r');

    expect(sent).toEqual(['pwd\r']);
    expect(onInputRefused).not.toHaveBeenCalled();
    session.dispose();
  });

  it('refuses a paste into the tail of a refused burst without duplicate warnings', async () => {
    let hostReady = true;
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const session = new PtySession(
      'terminal-paste-tail',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { holdInputWhileConnecting: true, onInputRefused, now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };
    vi.mocked(log.warn).mockClear();

    hostReady = false;
    pty.reportDroppedInput('curl ');
    hostReady = true;

    // Bracketed paste arriving right after recovery belongs to the refused burst.
    now += 100;
    pty.sendInput('\x1b[200~https://example.com\x1b[201~');
    // Extends the pause window, so another keystroke 500 ms later is still refused.
    now += 500;
    pty.sendInput('\r');
    expect(sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledOnce();

    // After pausing from the last refused chunk, fresh paste and typing succeed.
    now += REFUSED_BURST_PAUSE_MS;
    pty.sendInput('\x1b[200~echo ok\x1b[201~\r');
    expect(sent).toEqual(['\x1b[200~echo ok\x1b[201~\r']);
    expect(onInputRefused).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      'PtySession: dropped input while the session was unavailable',
      expect.objectContaining({
        droppedChunks: 1,
        droppedChars: 'curl '.length,
      })
    );
    expect(log.warn).toHaveBeenCalledWith(
      'PtySession: refused remaining typing burst after outage recovery',
      expect.objectContaining({
        droppedChunks: 2,
        droppedChars: '\x1b[200~https://example.com\x1b[201~'.length + 1,
      })
    );
    session.dispose();
  });

  it('does not let terminal-generated traffic extend a refused burst pause timer', async () => {
    let hostReady = true;
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const session = new PtySession(
      'terminal-generated-traffic',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { onInputRefused, now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };

    hostReady = false;
    pty.reportDroppedInput('abc');
    hostReady = true;

    // Focus/DECRPM reports arrive during the user's pause and must not keep the guard armed.
    now += 500;
    pty.sendInput('\x1b[I');
    now += 500;
    pty.sendInput('fresh\r');

    expect(sent).toEqual(['\x1b[I', 'fresh\r']);
    expect(onInputRefused).toHaveBeenCalledOnce();
    session.dispose();
  });

  it('accepts the first keystroke immediately after recovery when the user already paused during the outage', async () => {
    let hostReady = true;
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const session = new PtySession(
      'terminal-paused-offline',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { onInputRefused, now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };

    hostReady = false;
    pty.reportDroppedInput('ab');
    // User notices the read-only banner and stops typing while the outage continues.
    now += REFUSED_BURST_PAUSE_MS;
    hostReady = true;
    pty.sendInput('ls\r');

    expect(sent).toEqual(['ls\r']);
    expect(onInputRefused).toHaveBeenCalledOnce();
    session.dispose();
  });

  it('treats Ctrl+C on a ready writable session as a cancellation boundary, while keeping Enter guarded', async () => {
    let hostReady = true;
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const session = new PtySession(
      'terminal-ctrl-c',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { onInputRefused, now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };

    hostReady = false;
    pty.reportDroppedInput('rm -rf ');
    pty.sendInput('\x03');
    expect(sent).toEqual([]);

    hostReady = true;
    now += 50;
    // Enter is still refused as part of the interrupted burst.
    pty.sendInput('\r');
    expect(sent).toEqual([]);

    // Deliberate Ctrl+C clears the burst guard and goes through immediately.
    now += 50;
    pty.sendInput('\x03');
    expect(sent).toEqual(['\x03']);
    // Fresh typing after Ctrl+C is admitted immediately.
    now += 50;
    pty.sendInput('ls\r');
    expect(sent).toEqual(['\x03', 'ls\r']);
    expect(onInputRefused).toHaveBeenCalledOnce();
    session.dispose();
  });

  it('uses a monotonic clock so a backward system clock step cannot trap input', async () => {
    let wallClock = 1_700_000_000_000;
    let monoClock = 5_000;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallClock);
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => monoClock);
    let hostReady = true;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const session = new PtySession(
      'terminal-monotonic-clock',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { onInputRefused }
    );
    try {
      await session.connect();
      const pty = session.pty as unknown as {
        sendInput(data: string): void;
        reportDroppedInput(data: string): void;
      };

      // One refused key while unavailable, then the system clock steps backward by 60 s.
      vi.mocked(log.warn).mockClear();
      hostReady = false;
      pty.reportDroppedInput('x');
      expect(onInputRefused).toHaveBeenCalledOnce();
      hostReady = true;
      wallClock -= 60_000;

      // Tail within 1 s is refused; guardedInput also uses the monotonic clock (never negative forMs).
      monoClock += 100;
      wallClock += 100;
      pty.sendInput('tail');
      expect(sent).toEqual([]);

      // After >1 s of monotonic time, typing is admitted even though Date.now() is still ~58 s behind.
      monoClock += 2_000;
      wallClock += 2_000;
      pty.sendInput('echo ok\r');
      expect(sent).toEqual(['echo ok\r']);
      expect(onInputRefused).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledWith(
        'PtySession: dropped input while the session was unavailable',
        expect.objectContaining({ durationMs: 2_100 })
      );
      expect(log.warn).toHaveBeenCalledWith(
        'PtySession: refused remaining typing burst after outage recovery',
        expect.objectContaining({ durationMs: 2_000 })
      );
    } finally {
      dateSpy.mockRestore();
      perfSpy.mockRestore();
      session.dispose();
    }
  });

  it('does not warn or arm the guard while a non-holding pane is still starting, but does after it has been ready', async () => {
    let hostReady = true;
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const gate = deferred<void>();
    const session = new PtySession(
      'agent-local-startup',
      async () => gate.promise,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { onInputRefused, now: () => now }
    );

    const connecting = session.connect();
    await Promise.resolve();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };

    // Early keys during initial local startup drop silently with no toast and no burst guard.
    pty.sendInput('early');
    expect(onInputRefused).not.toHaveBeenCalled();

    gate.resolve();
    await connecting;
    now += 50;
    pty.sendInput('immediate\r');
    expect(sent).toEqual(['immediate\r']);
    expect(onInputRefused).not.toHaveBeenCalled();

    // Once the pane has been ready, a later outage warns once and guards the burst tail.
    hostReady = false;
    pty.reportDroppedInput('prefix ');
    expect(onInputRefused).toHaveBeenCalledOnce();
    hostReady = true;
    now += 50;
    pty.sendInput('tail\r');
    expect(sent).toEqual(['immediate\r']);

    now += REFUSED_BURST_PAUSE_MS;
    pty.sendInput('after-pause\r');
    expect(sent).toEqual(['immediate\r', 'after-pause\r']);
    expect(onInputRefused).toHaveBeenCalledOnce();
    session.dispose();
  });

  it('keeps refusing during reconnect after keys are lost (#3459), and guards suffixes after a failed attach', async () => {
    let hostReady = true;
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const gates: Array<ReturnType<typeof deferred<void>>> = [];
    const session = new PtySession(
      'terminal-reattach-refusing',
      async () => {
        const gate = deferred<void>();
        gates.push(gate);
        await gate.promise;
      },
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { holdInputWhileConnecting: true, onInputRefused, now: () => now }
    );

    // 1. Outage refusal during connecting stays sticky until ready (#3459): keys typed after a
    // pause while STILL connecting are not held and replayed.
    const first = session.connect();
    await Promise.resolve();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };
    pty.sendInput('stale ');
    hostReady = false;
    session.interruptHeldInput();
    pty.reportDroppedInput('mid');
    hostReady = true;
    now += REFUSED_BURST_PAUSE_MS;
    pty.sendInput('still-connecting\r');
    gates.shift()!.resolve();
    await first;
    expect(sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledOnce();

    // 2. Failed attach discarding held input arms the guard and warns once so immediate retry
    // does not replay a suffix.
    onInputRefused.mockClear();
    sent.length = 0;
    now += REFUSED_BURST_PAUSE_MS;
    const failing = session.refreshAttachment().catch(() => {});
    await Promise.resolve();
    pty.sendInput('prefix ');
    gates.shift()!.reject(new Error('attach failed'));
    await failing;
    expect(session.status).toBe('disconnected');
    expect(onInputRefused).toHaveBeenCalledOnce();
    expect(onInputRefused).toHaveBeenCalledWith('gap');

    const retry = session.connect();
    await Promise.resolve();
    now += 50;
    pty.sendInput('suffix\r');
    gates.shift()!.resolve();
    await retry;
    expect(sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledOnce();
    session.dispose();
  });

  it('drops held keys silently when the initial attach fails (matching main), with no toast or burst guard', async () => {
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const gates: Array<ReturnType<typeof deferred<void>>> = [];
    const session = new PtySession(
      'terminal-initial-attach-fail',
      async () => {
        const gate = deferred<void>();
        gates.push(gate);
        await gate.promise;
      },
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => true,
      { holdInputWhileConnecting: true, onInputRefused, now: () => now }
    );

    const first = session.connect().catch(() => {});
    await Promise.resolve();
    const pty = session.pty as unknown as { sendInput(data: string): void };
    pty.sendInput('prefix ');
    gates.shift()!.reject(new Error('initial attach failed'));
    await first;
    expect(session.status).toBe('disconnected');
    expect(onInputRefused).not.toHaveBeenCalled();

    // Retry immediately: no burst guard was armed by the initial attach failure.
    const retry = session.connect();
    await Promise.resolve();
    now += 50;
    pty.sendInput('fresh\r');
    gates.shift()!.resolve();
    await retry;
    expect(sent).toEqual(['fresh\r']);
    expect(onInputRefused).not.toHaveBeenCalled();
    session.dispose();
  });

  it('never rolls the refused-burst guard backwards when a failed re-attach follows a size-cap refusal', async () => {
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const gates: Array<ReturnType<typeof deferred<void>>> = [];
    const session = new PtySession(
      'terminal-no-rollback',
      async () => {
        const gate = deferred<void>();
        gates.push(gate);
        await gate.promise;
      },
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => true,
      { holdInputWhileConnecting: true, onInputRefused, now: () => now }
    );
    // Reach ready first so a subsequent re-attach failure takes the post-ready gap path.
    const initial = session.connect();
    await Promise.resolve();
    gates.shift()!.resolve();
    await initial;

    const pty = session.pty as unknown as {
      sendInput(data: string): void;
    };
    const reattach = session.refreshAttachment().catch(() => {});
    await Promise.resolve();
    pty.sendInput('prefix ');
    // Wait more than 1 s, then hit the size cap so the latest refusal is recent while heldLastAt is older.
    now += REFUSED_BURST_PAUSE_MS + 500;
    pty.sendInput('x'.repeat(HELD_INPUT_MAX_CHARS));
    gates.shift()!.reject(new Error('attach failed'));
    await reattach;

    const retry = session.connect();
    await Promise.resolve();
    now += 100;
    pty.sendInput('suffix\r');
    gates.shift()!.resolve();
    await retry;
    expect(sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledOnce();
    session.dispose();
  });

  it('ignores empty input chunks while unavailable without warning or arming the guard', async () => {
    let hostReady = true;
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const session = new PtySession(
      'terminal-empty-input',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { onInputRefused, now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };

    hostReady = false;
    pty.sendInput('');
    pty.reportDroppedInput('');
    expect(onInputRefused).not.toHaveBeenCalled();

    hostReady = true;
    now += 50;
    pty.sendInput('ok\r');
    expect(sent).toEqual(['ok\r']);
    expect(onInputRefused).not.toHaveBeenCalled();
    session.dispose();
  });

  it('arms the burst guard from the last held key when held input ages out at ready or during connect', async () => {
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const gates: Array<ReturnType<typeof deferred<void>>> = [];
    const session = new PtySession(
      'terminal-age-guard',
      async () => {
        const gate = deferred<void>();
        gates.push(gate);
        await gate.promise;
      },
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => true,
      { holdInputWhileConnecting: true, onInputRefused, now: () => now }
    );

    // 1. Held input ages out when connect finishes (releaseHeld): guard starts from lastHeldAt.
    const first = session.connect();
    await Promise.resolve();
    const pty = session.pty as unknown as { sendInput(data: string): void };
    pty.sendInput('old ');
    now += HELD_INPUT_MAX_AGE_MS;
    pty.sendInput('recent');
    now += 100;
    gates.shift()!.resolve();
    await first;
    expect(sent).toEqual([]);
    expect(onInputRefused).toHaveBeenCalledOnce();
    expect(onInputRefused).toHaveBeenCalledWith('age');

    // Within 1 s of 'recent', tail is refused.
    now += 100;
    pty.sendInput('tail\r');
    expect(sent).toEqual([]);
    // After 1 s pause, fresh input goes through.
    now += REFUSED_BURST_PAUSE_MS;
    pty.sendInput('fresh\r');
    expect(sent).toEqual(['fresh\r']);

    // 2. Held input ages out while still connecting (hold): warns once for the new episode and guards tail.
    const reattach = session.refreshAttachment();
    await Promise.resolve();
    pty.sendInput('start ');
    now += HELD_INPUT_MAX_AGE_MS + 1;
    pty.sendInput('overflow');
    expect(onInputRefused).toHaveBeenCalledTimes(2);
    gates.shift()!.resolve();
    await reattach;
    now += 100;
    pty.sendInput('tail2\r');
    expect(sent).toEqual(['fresh\r']);
    now += REFUSED_BURST_PAUSE_MS;
    pty.sendInput('ok\r');
    expect(sent).toEqual(['fresh\r', 'ok\r']);
    session.dispose();
  });

  it('warns once per separate outage episode and flushes/resets guard state on dispose', async () => {
    let hostReady = true;
    let now = 1_000;
    const sent: string[] = [];
    const onInputRefused = vi.fn();
    const gate = deferred<void>();
    let gateNext = false;
    const session = new PtySession(
      'terminal-episodes-dispose',
      async () => {
        if (gateNext) await gate.promise;
      },
      undefined,
      undefined,
      { connect: () => () => {}, sendInput: (data) => sent.push(data) },
      () => hostReady,
      { onInputRefused, now: () => now }
    );
    await session.connect();
    const pty = session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    };

    // Episode 1
    hostReady = false;
    pty.reportDroppedInput('one');
    expect(onInputRefused).toHaveBeenCalledTimes(1);
    hostReady = true;
    now += REFUSED_BURST_PAUSE_MS;

    // Episode 2 after a quiet pause warns again.
    hostReady = false;
    pty.reportDroppedInput('two');
    expect(onInputRefused).toHaveBeenCalledTimes(2);
    hostReady = true;
    now += 100;
    vi.mocked(log.warn).mockClear();
    pty.sendInput('guarded-before-dispose');
    expect(sent).toEqual([]);

    // dispose() flushes guardedInput and resets hasBeenReady + burst guard.
    session.dispose();
    expect(log.warn).toHaveBeenCalledWith(
      'PtySession: refused remaining typing burst after outage recovery',
      expect.objectContaining({ droppedChunks: 1, droppedChars: 'guarded-before-dispose'.length })
    );

    // Reconnecting after dispose behaves as a fresh startup (no stale guard or warning).
    onInputRefused.mockClear();
    gateNext = true;
    const reconnect = session.connect();
    await Promise.resolve();
    const pty2 = session.pty as unknown as { sendInput(data: string): void };
    pty2.sendInput('startup-drop');
    expect(onInputRefused).not.toHaveBeenCalled();
    gate.resolve();
    await reconnect;
    pty2.sendInput('after-dispose\r');
    expect(sent).toEqual(['after-dispose\r']);
    session.dispose();
  });
});

describe('retained terminal attachment recovery', () => {
  it('resize during outage is sent when the host returns on the same generation', async () => {
    let hostReady = true;
    const resize = vi.fn();
    const session = new PtySession(
      'terminal',
      undefined,
      undefined,
      undefined,
      { connect: () => () => {}, resize },
      () => hostReady
    );
    await session.connect();
    const pty = session.pty as unknown as { connector: FrontendPtyConnector };

    hostReady = false;
    pty.connector.resize?.(100, 40);
    session.resumeIfRequested();
    expect(resize).not.toHaveBeenCalled();

    hostReady = true;
    session.resumeIfRequested();
    session.resumeIfRequested();
    expect(resize.mock.calls).toEqual([[100, 40]]);
    session.dispose();
  });

  it('retries failed reconciliation without replacing the displayed terminal', async () => {
    const prepare = vi.fn(async () => {});
    const session = new PtySession('terminal', prepare);
    await session.connect();
    const display = session.pty;
    prepare.mockRejectedValueOnce(new Error('Temporary attachment failure'));
    await expect(session.refreshAttachment()).rejects.toThrow('Temporary attachment failure');
    expect(session.status).toBe('disconnected');
    await session.connect();
    expect(session.status).toBe('ready');
    expect(session.pty).toBe(display);
    expect(prepare).toHaveBeenCalledTimes(3);
    session.dispose();
  });

  it('runs a newer reconciliation after an in-flight attachment finishes', async () => {
    const prepare = vi.fn(async () => {});
    const session = new PtySession('terminal', prepare);
    await session.connect();
    const gate = deferred<void>();
    prepare.mockReturnValueOnce(gate.promise);
    const old = session.refreshAttachment();
    await Promise.resolve();
    const current = session.refreshAttachment();
    gate.resolve();
    await Promise.all([old, current]);
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(session.status).toBe('ready');
    session.dispose();
  });

  it('recovers a newer request even when the superseded preparation fails', async () => {
    const prepare = vi.fn(async () => {});
    const session = new PtySession('terminal', prepare);
    await session.connect();
    const gate = deferred<void>();
    prepare.mockReturnValueOnce(gate.promise);
    const old = session.refreshAttachment();
    await Promise.resolve();
    const current = session.refreshAttachment();
    gate.reject(new Error('Superseded backend disconnected'));
    await Promise.all([old, current]);
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(session.status).toBe('ready');
    session.dispose();
  });

  it('settles unsuccessful preparation as disconnected and permits a later retry', async () => {
    const prepare = vi.fn<() => Promise<void | false>>(async () => {});
    const session = new PtySession('terminal', prepare);
    await session.connect();
    const display = session.pty;
    prepare.mockResolvedValueOnce(false);
    await session.refreshAttachment();
    expect(session.status).toBe('disconnected');
    await session.connect();
    expect(session.status).toBe('ready');
    expect(session.pty).toBe(display);
    session.dispose();
  });

  it('drops offline input, rehydrates the backend, and retains the displayed terminal', async () => {
    let usable = true;
    let now = 1_000;
    const prepare = vi.fn(async () => {});
    const sendInput = vi.fn();
    const session = new PtySession(
      'terminal',
      prepare,
      undefined,
      undefined,
      { connect: () => () => {}, sendInput },
      () => usable,
      { now: () => now }
    );
    await session.connect();
    const display = session.pty;
    display?.sendInput('before');
    usable = false;
    display?.sendInput('must-not-replay');
    usable = true;
    await session.refreshAttachment();
    expect(session.pty).toBe(display);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(sendInput.mock.calls).toEqual([['before']]);
    now += REFUSED_BURST_PAUSE_MS;
    display?.sendInput('after');
    expect(sendInput.mock.calls).toEqual([['before'], ['after']]);
    session.dispose();
  });
});
