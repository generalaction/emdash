/**
 * Model-based property: PtySession refused-burst guard and type-ahead state machine (#3489).
 *
 * Law:
 * - After user input is refused (outage / read-only drop, hold cap, or gap), any follow-up user
 *   input arriving within REFUSED_BURST_PAUSE_MS (measured on the monotonic clock) is refused
 *   without a duplicate warning, even after the session recovers to `ready`.
 * - A quiet gap >= REFUSED_BURST_PAUSE_MS, or Ctrl+C (`\x03`) on a ready writable session, ends
 *   the refused burst and admits subsequent input.
 * - Terminal-generated replies (e.g. focus reports) never arm or extend the burst guard and are
 *   never held for replay.
 * - A non-holding pane (local/remote agent pane) that has never reached `ready` while the host is
 *   available drops startup keys silently without warning or arming the guard.
 * - Backward steps in `Date.now()` never freeze or extend the monotonic burst window.
 * - Sticky `#3459` reconnect refusal stays active until `releaseHeld()` when the session becomes
 *   ready; keys typed after a gap during the same connecting episode are never held or replayed.
 */
import { deferred } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { FrontendPtyConnector } from '../../api/browser/pty/pty';
import {
  HELD_INPUT_MAX_AGE_MS,
  HELD_INPUT_MAX_CHARS,
  type HeldInputRefusal,
  PtySession,
  type PtySessionStatus,
  REFUSED_BURST_PAUSE_MS,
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
    reportDroppedInput(data: string) {
      this.connector.dropped?.(data);
    }
    dispose() {}
  },
}));

vi.mock('@core/primitives/logging/browser/logger', () => ({ log: { warn: vi.fn() } }));

type Model = {
  readonly holdInputWhileConnecting: boolean;
  status: PtySessionStatus;
  hasBeenReady: boolean;
  connectionRequested: boolean;
  hostUp: boolean;
  monoClock: number;
  wallClock: number;
  pendingConnect: boolean;
  version: number;
  activeConnectVersion: number;
  held: string[];
  heldChars: number;
  heldSince: number | undefined;
  heldLastAt: number | undefined;
  refusing: boolean;
  refusedBurstLastAt: number | undefined;
  refusedBurstWarned: boolean;
  sent: string[];
  warnings: HeldInputRefusal[];
};

type Real = {
  session: PtySession;
  hostUp: boolean;
  monoClock: number;
  wallClock: number;
  gates: Array<{ gate: ReturnType<typeof deferred<void>>; version: number }>;
  sent: string[];
  warnings: HeldInputRefusal[];
  dateSpy: ReturnType<typeof vi.spyOn>;
  perfSpy: ReturnType<typeof vi.spyOn>;
};

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function modelHoldsInput(m: Model): boolean {
  return m.status === 'connecting' && m.holdInputWhileConnecting;
}

function modelInBurst(m: Model): boolean {
  return (
    m.refusedBurstLastAt !== undefined &&
    m.monoClock - m.refusedBurstLastAt < REFUSED_BURST_PAUSE_MS
  );
}

function modelAdvanceBurst(m: Model, at: number): void {
  m.refusedBurstLastAt =
    m.refusedBurstLastAt !== undefined ? Math.max(m.refusedBurstLastAt, at) : at;
}

function modelResetHeld(m: Model): void {
  m.held = [];
  m.heldChars = 0;
  m.heldSince = undefined;
  m.heldLastAt = undefined;
}

function modelIsHeldTooOld(m: Model): boolean {
  return m.heldSince !== undefined && m.monoClock - m.heldSince > HELD_INPUT_MAX_AGE_MS;
}

function modelRefuse(m: Model, reason: HeldInputRefusal, burstAt?: number): void {
  if (!m.refusing && !modelInBurst(m)) m.refusedBurstWarned = false;
  const lastHeldAt = m.heldLastAt;
  m.refusing = true;
  if (reason !== 'size') modelResetHeld(m);
  modelAdvanceBurst(m, burstAt ?? lastHeldAt ?? m.monoClock);
  if (!m.refusedBurstWarned) {
    m.refusedBurstWarned = true;
    m.warnings.push(reason);
  }
}

function modelInterrupt(m: Model): void {
  if (m.refusing) modelResetHeld(m);
  else modelRefuse(m, 'gap');
}

function modelRecordRefused(m: Model, reason: HeldInputRefusal = 'unavailable'): void {
  if (!m.refusing && !modelInBurst(m)) m.refusedBurstWarned = false;
  modelAdvanceBurst(m, m.monoClock);
  if (!m.refusedBurstWarned) {
    m.refusedBurstWarned = true;
    m.warnings.push(reason);
  }
}

function modelClearBurst(m: Model): void {
  m.refusedBurstLastAt = undefined;
  m.refusedBurstWarned = false;
}

function assertAgreement(m: Model, r: Real): void {
  expect(r.session.status).toBe(m.status);
  expect(r.sent).toEqual(m.sent);
  expect(r.warnings).toEqual(m.warnings);
}

type PtyShim = {
  sendInput(data: string): void;
  reportDroppedInput(data: string): void;
};

function ptyOf(r: Real): PtyShim {
  return r.session.pty as unknown as PtyShim;
}

class ConnectCmd implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>): boolean {
    return !m.pendingConnect && m.hostUp && m.status !== 'ready';
  }
  async run(m: Model, r: Real): Promise<void> {
    m.connectionRequested = true;
    m.status = 'connecting';
    m.pendingConnect = true;
    m.activeConnectVersion = m.version;
    void r.session.connect().catch(() => {});
    await flushMicrotasks();
    assertAgreement(m, r);
  }
  toString = () => 'connect';
}

class CompleteAttachCmd implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>): boolean {
    return m.pendingConnect;
  }
  async run(m: Model, r: Real): Promise<void> {
    const next = r.gates.shift();
    if (!next) return;
    next.gate.resolve();
    await flushMicrotasks();

    if (next.version === m.version) {
      if (m.hostUp) {
        const wasRefusing = m.refusing;
        m.refusing = false;
        if (modelIsHeldTooOld(m)) {
          const lastHeldAt = m.heldLastAt;
          modelResetHeld(m);
          if (!wasRefusing) {
            m.refusedBurstLastAt = lastHeldAt ?? m.monoClock;
            if (!m.refusedBurstWarned) {
              m.refusedBurstWarned = true;
              m.warnings.push('age');
            }
          }
        } else if (m.held.length > 0) {
          m.sent.push(m.held.join(''));
          modelResetHeld(m);
        }
        m.hasBeenReady = true;
        m.status = 'ready';
      } else {
        m.status = 'disconnected';
        if (m.held.length > 0) {
          modelRefuse(m, 'gap');
          m.refusing = false;
        } else {
          modelResetHeld(m);
          m.refusing = false;
        }
      }
      m.pendingConnect = false;
    } else if (!m.hostUp) {
      m.status = 'disconnected';
      if (m.held.length > 0) {
        modelRefuse(m, 'gap');
        m.refusing = false;
      } else {
        modelResetHeld(m);
        m.refusing = false;
      }
      m.pendingConnect = false;
    }
    assertAgreement(m, r);
  }
  toString = () => 'completeAttach';
}

class FailAttachCmd implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>): boolean {
    return m.pendingConnect;
  }
  async run(m: Model, r: Real): Promise<void> {
    const next = r.gates.shift();
    if (!next) return;
    next.gate.reject(new Error('attach failed'));
    await flushMicrotasks();

    if (next.version === m.version || !m.hostUp) {
      m.status = 'disconnected';
      if (m.held.length > 0) {
        modelRefuse(m, 'gap');
        m.refusing = false;
      } else {
        modelResetHeld(m);
        m.refusing = false;
      }
      m.pendingConnect = false;
    }
    assertAgreement(m, r);
  }
  toString = () => 'failAttach';
}

class TypeCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly data: string) {}
  check(m: Readonly<Model>): boolean {
    return m.status !== 'disconnected' || m.hasBeenReady;
  }
  async run(m: Model, r: Real): Promise<void> {
    if (!r.session.pty) return;
    const inBurst = modelInBurst(m);
    if (m.status === 'ready' && m.hostUp) {
      if (this.data === '\x03') {
        modelClearBurst(m);
        m.sent.push(this.data);
      } else if (inBurst) {
        modelAdvanceBurst(m, m.monoClock);
        if (!m.refusedBurstWarned) {
          m.refusedBurstWarned = true;
          m.warnings.push('unavailable');
        }
      } else {
        modelClearBurst(m);
        m.sent.push(this.data);
      }
    } else if (!modelHoldsInput(m)) {
      if (!m.hasBeenReady && m.hostUp) {
        // Initial local startup: drop silently.
      } else {
        modelRecordRefused(m);
      }
    } else if (!m.hostUp) {
      if (m.held.length > 0 || m.refusing) modelInterrupt(m);
      modelRecordRefused(m);
    } else if (m.refusing || inBurst) {
      modelRecordRefused(m);
    } else {
      modelClearBurst(m);
      if (modelIsHeldTooOld(m)) {
        modelRefuse(m, 'age', m.monoClock);
        modelRecordRefused(m, 'age');
      } else if (m.heldChars + this.data.length > HELD_INPUT_MAX_CHARS) {
        modelRefuse(m, 'size', m.monoClock);
        modelRecordRefused(m, 'size');
      } else {
        m.heldSince ??= m.monoClock;
        m.heldLastAt = m.monoClock;
        m.held.push(this.data);
        m.heldChars += this.data.length;
      }
    }

    ptyOf(r).sendInput(this.data);
    assertAgreement(m, r);
  }
  toString = () =>
    `type(${this.data === '\x03' ? 'Ctrl+C' : this.data.length > 16 ? `len=${this.data.length}` : JSON.stringify(this.data)})`;
}

class TerminalReplyCmd implements fc.AsyncCommand<Model, Real> {
  check(m: Readonly<Model>): boolean {
    return m.status !== 'disconnected' || m.hasBeenReady;
  }
  async run(m: Model, r: Real): Promise<void> {
    if (!r.session.pty) return;
    if (m.status === 'ready' && m.hostUp) {
      m.sent.push('\x1b[I');
    }
    ptyOf(r).sendInput('\x1b[I');
    assertAgreement(m, r);
  }
  toString = () => 'terminalReply';
}

class DropReadOnlyCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly data: string) {}
  check(m: Readonly<Model>): boolean {
    return (m.status !== 'disconnected' || m.hasBeenReady) && !m.hostUp;
  }
  async run(m: Model, r: Real): Promise<void> {
    if (!r.session.pty) return;
    if (modelHoldsInput(m) && (m.held.length > 0 || m.refusing)) modelInterrupt(m);
    modelRecordRefused(m);
    ptyOf(r).reportDroppedInput(this.data);
    assertAgreement(m, r);
  }
  toString = () => `dropReadOnly(${JSON.stringify(this.data)})`;
}

class HostToggleCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly up: boolean) {}
  check(m: Readonly<Model>): boolean {
    return m.hostUp !== this.up;
  }
  async run(m: Model, r: Real): Promise<void> {
    m.hostUp = this.up;
    r.hostUp = this.up;
    if (!this.up) {
      if (modelHoldsInput(m) && m.held.length > 0) modelInterrupt(m);
      r.session.interruptHeldInput();
    }
    assertAgreement(m, r);
  }
  toString = () => (this.up ? 'hostUp' : 'hostDown');
}

class AdvanceClockCmd implements fc.AsyncCommand<Model, Real> {
  constructor(readonly deltaMs: number) {}
  check(): boolean {
    return true;
  }
  async run(m: Model, r: Real): Promise<void> {
    m.monoClock += this.deltaMs;
    m.wallClock += this.deltaMs;
    r.monoClock = m.monoClock;
    r.wallClock = m.wallClock;
    assertAgreement(m, r);
  }
  toString = () => `advance(${this.deltaMs}ms)`;
}

class StepWallClockBackCmd implements fc.AsyncCommand<Model, Real> {
  check(): boolean {
    return true;
  }
  async run(m: Model, r: Real): Promise<void> {
    m.wallClock -= 60_000;
    r.wallClock = m.wallClock;
    assertAgreement(m, r);
  }
  toString = () => 'stepWallClockBack(-60s)';
}

const commandArb = fc.commands(
  [
    fc.constant(new ConnectCmd()),
    fc.constant(new CompleteAttachCmd()),
    fc.constant(new FailAttachCmd()),
    fc
      .oneof(
        { weight: 5, arbitrary: fc.constantFrom('a', 'rm ', 'ls\r', '\r') },
        { weight: 2, arbitrary: fc.constant('\x03') },
        { weight: 1, arbitrary: fc.constant('p'.repeat(HELD_INPUT_MAX_CHARS - 2)) }
      )
      .map((data) => new TypeCmd(data)),
    fc.constant(new TerminalReplyCmd()),
    fc.constantFrom('x', 'rm -rf ').map((data) => new DropReadOnlyCmd(data)),
    fc.constant(new HostToggleCmd(false)),
    fc.constant(new HostToggleCmd(true)),
    fc
      .constantFrom(0, 50, 500, REFUSED_BURST_PAUSE_MS - 1, REFUSED_BURST_PAUSE_MS, 31_000)
      .map((ms) => new AdvanceClockCmd(ms)),
    fc.constant(new StepWallClockBackCmd()),
  ],
  { maxCommands: 45 }
);

describe('PtySession burst guard model-based property (#3489)', () => {
  it('matches the reference model across connecting, outages, recovery, pauses, Ctrl+C, and wall-clock jumps', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), commandArb, async (holdInputWhileConnecting, cmds) => {
        let model!: Model;
        let real!: Real;
        const setup = () => {
          model = {
            holdInputWhileConnecting,
            status: 'disconnected',
            hasBeenReady: false,
            connectionRequested: false,
            hostUp: true,
            monoClock: 10_000,
            wallClock: 1_700_000_000_000,
            pendingConnect: false,
            version: 0,
            activeConnectVersion: 0,
            held: [],
            heldChars: 0,
            heldSince: undefined,
            heldLastAt: undefined,
            refusing: false,
            refusedBurstLastAt: undefined,
            refusedBurstWarned: false,
            sent: [],
            warnings: [],
          };
          const gates: Real['gates'] = [];
          const sent: string[] = [];
          const warnings: HeldInputRefusal[] = [];
          const state: Real = {
            session: null as unknown as PtySession,
            hostUp: true,
            monoClock: model.monoClock,
            wallClock: model.wallClock,
            gates,
            sent,
            warnings,
            dateSpy: vi.spyOn(Date, 'now').mockImplementation(() => state.wallClock),
            perfSpy: vi.spyOn(performance, 'now').mockImplementation(() => state.monoClock),
          };
          state.session = new PtySession(
            'prop-session',
            undefined,
            undefined,
            undefined,
            {
              connect: async () => {
                const gate = deferred<void>();
                gates.push({ gate, version: model.version });
                await gate.promise;
                return () => {};
              },
              sendInput: (data) => sent.push(data),
            },
            () => state.hostUp,
            {
              holdInputWhileConnecting,
              onInputRefused: (reason) => warnings.push(reason),
            }
          );
          real = state;
          return { model, real };
        };

        try {
          await fc.asyncModelRun(setup, cmds);
        } finally {
          real?.session.dispose();
          real?.dateSpy.mockRestore();
          real?.perfSpy.mockRestore();
        }
      })
    );
  });
});
