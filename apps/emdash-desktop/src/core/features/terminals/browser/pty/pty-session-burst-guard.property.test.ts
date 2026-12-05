/**
 * Model-based property: PtySession refused-burst guard and Escape consistency (#3489).
 *
 * Unlike a field-for-field mirror, the model tracks only the user-visible input history
 * (what was typed, when, and which tokens reached the PTY) plus environment facts
 * (host availability, monotonic clock, and whether the session has ever been ready).
 *
 * Invariants verified after every command across random schedules of typing, outages,
 * re-attaches, pauses, Ctrl+C, Escape, terminal replies, and backward wall-clock jumps:
 *   I-1  No tail fragment leak: if any user token in a burst (spaced < 1000 ms apart, not
 *        separated by a delivered Ctrl+C) fails to reach the PTY, no later user token in
 *        that same burst may reach the PTY.
 *   I-2  Order & at-most-once: every user token reaching the PTY was typed once and arrives
 *        in typing order.
 *   I-3  Liveness after pause or Ctrl+C: when ready + host up and >= 1000 ms have elapsed
 *        since the last user keystroke (or Ctrl+C was just delivered while ready), the next
 *        user keystroke reaches the PTY immediately.
 *   I-4  Escape / canAcceptUserInput() agreement: Escape (`\x1b`) reaches the PTY if and only
 *        if `session.canAcceptUserInput()` was true immediately beforehand.
 *   I-5  Initial local startup quietness: before the session has ever reached `ready` while
 *        the host stays available, non-holding panes and failed initial attaches emit 0
 *        refusal warnings and never arm a burst guard.
 *   I-6  Monotonic clock immunity: backward Date.now() jumps never break I-3 after >= 1000 ms
 *        of monotonic time.
 */
import { deferred } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { FrontendPtyConnector } from '../../api/browser/pty/pty';
import {
  type HeldInputRefusal,
  PtySession,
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

type TypedToken = {
  readonly id: number;
  readonly token: string;
  readonly burstId: number;
  readonly at: number;
  /** True when the token was typed during initial startup before ever becoming ready while host was up. */
  readonly initialStartup: boolean;
};

type SpecModel = {
  readonly holdInputWhileConnecting: boolean;
  hostUp: boolean;
  hasEverBeenReady: boolean;
  monoClock: number;
  nextTokenId: number;
  currentBurstId: number;
  lastUserAt: number | undefined;
  /** Tokens typed by the user (excluding terminal-generated replies). */
  typed: TypedToken[];
  /** Highest token index already observed in `sent`. */
  lastDeliveredIndex: number;
  /** Token IDs observed in `sent` so far. */
  deliveredIds: Set<number>;
  /** True if the current burst had a refusal while ready or post-ready (excluding silent initial startup). */
  burstsWithRefusal: Set<number>;
  /** Number of connect promises currently in flight. */
  pendingAttaches: number;
};

type Real = {
  session: PtySession;
  hostUp: boolean;
  monoClock: number;
  wallClock: number;
  gates: Array<ReturnType<typeof deferred<void>>>;
  sent: string[];
  warnings: HeldInputRefusal[];
  dateSpy: ReturnType<typeof vi.spyOn>;
  perfSpy: ReturnType<typeof vi.spyOn>;
};

const TOKEN_RE = /\[u(\d+)\]/g;
const FOCUS_IN = '\x1b[I';

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function advanceBurstIfPaused(m: SpecModel): void {
  if (m.lastUserAt !== undefined && m.monoClock - m.lastUserAt >= REFUSED_BURST_PAUSE_MS) {
    m.currentBurstId += 1;
  }
}

/** Reconciles the real `sent` stream against the user-visible history and checks I-1 & I-2. */
function assertHistoryInvariants(m: SpecModel, r: Real): void {
  const observedIds: number[] = [];
  for (const chunk of r.sent) {
    for (const match of chunk.matchAll(TOKEN_RE)) {
      observedIds.push(Number(match[1]));
    }
  }

  // I-2: every delivered token was typed, appears at most once, and arrives in typing order.
  const seen = new Set<number>();
  let prevIndex = -1;
  for (const id of observedIds) {
    expect(seen.has(id)).toBe(false);
    seen.add(id);
    const idx = m.typed.findIndex((entry) => entry.id === id);
    expect(idx).toBeGreaterThan(prevIndex);
    prevIndex = idx;
  }
  m.deliveredIds = seen;
  m.lastDeliveredIndex = prevIndex;

  // I-1: within any non-initial-startup burst that is settled (session is ready and not holding),
  // a delivered token must never follow a missing token in the same burst.
  if (r.session.status === 'ready') {
    const missingInBurst = new Set<number>();
    for (const entry of m.typed) {
      if (entry.initialStartup) continue;
      const delivered = seen.has(entry.id);
      if (!delivered) {
        missingInBurst.add(entry.burstId);
      } else {
        expect(missingInBurst.has(entry.burstId)).toBe(false);
      }
    }
  }
}

class ConnectCmd implements fc.AsyncCommand<SpecModel, Real> {
  check(m: SpecModel): boolean {
    return m.hostUp && m.pendingAttaches === 0;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    if (r.session.status === 'ready') return;
    m.pendingAttaches += 1;
    void r.session.connect().catch(() => {});
    await flushMicrotasks();
    assertHistoryInvariants(m, r);
  }
  toString() {
    return 'Connect';
  }
}

class ResolveAttachCmd implements fc.AsyncCommand<SpecModel, Real> {
  check(m: SpecModel): boolean {
    return m.pendingAttaches > 0;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    const gate = r.gates.shift();
    if (!gate) return;
    m.pendingAttaches = Math.max(0, m.pendingAttaches - 1);
    gate.resolve();
    await flushMicrotasks();
    if (r.session.status === 'ready') m.hasEverBeenReady = true;
    assertHistoryInvariants(m, r);
  }
  toString() {
    return 'ResolveAttach';
  }
}

class FailAttachCmd implements fc.AsyncCommand<SpecModel, Real> {
  check(m: SpecModel): boolean {
    return m.pendingAttaches > 0;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    const gate = r.gates.shift();
    if (!gate) return;
    m.pendingAttaches = Math.max(0, m.pendingAttaches - 1);
    const warningsBefore = r.warnings.length;
    gate.reject(new Error('attach failed'));
    await flushMicrotasks();
    // I-5: initial attach failure never emits a refusal warning when host stayed up.
    if (!m.hasEverBeenReady && m.hostUp) {
      expect(r.warnings.length).toBe(warningsBefore);
    }
    assertHistoryInvariants(m, r);
  }
  toString() {
    return 'FailAttach';
  }
}

class HostToggleCmd implements fc.AsyncCommand<SpecModel, Real> {
  constructor(private readonly up: boolean) {}
  check(m: SpecModel): boolean {
    return m.hostUp !== this.up;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    m.hostUp = this.up;
    r.hostUp = this.up;
    if (!this.up) {
      r.session.interruptHeldInput();
    } else {
      r.session.resumeIfRequested();
    }
    await flushMicrotasks();
    assertHistoryInvariants(m, r);
  }
  toString() {
    return this.up ? 'HostUp' : 'HostDown';
  }
}

class ReattachCmd implements fc.AsyncCommand<SpecModel, Real> {
  check(m: SpecModel): boolean {
    return m.hostUp && m.hasEverBeenReady && m.pendingAttaches === 0;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    m.pendingAttaches += 1;
    void r.session.refreshAttachment().catch(() => {});
    await flushMicrotasks();
    assertHistoryInvariants(m, r);
  }
  toString() {
    return 'Reattach';
  }
}

class TickCmd implements fc.AsyncCommand<SpecModel, Real> {
  constructor(private readonly deltaMs: number) {}
  check(): boolean {
    return true;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    m.monoClock += this.deltaMs;
    r.monoClock += this.deltaMs;
    r.wallClock += this.deltaMs;
  }
  toString() {
    return `Tick(+${this.deltaMs}ms)`;
  }
}

class WallClockBackwardCmd implements fc.AsyncCommand<SpecModel, Real> {
  constructor(private readonly jumpMs: number) {}
  check(): boolean {
    return true;
  }
  async run(_m: SpecModel, r: Real): Promise<void> {
    r.wallClock -= this.jumpMs;
  }
  toString() {
    return `WallClockBack(-${this.jumpMs}ms)`;
  }
}

class TypeUserCmd implements fc.AsyncCommand<SpecModel, Real> {
  constructor(private readonly viaReadOnlyDrop: boolean) {}
  check(m: SpecModel): boolean {
    if (this.viaReadOnlyDrop) return !m.hostUp;
    return true;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    const pty = r.session.pty as unknown as {
      sendInput(data: string): void;
      reportDroppedInput(data: string): void;
    } | null;
    if (!pty) return;

    const wasPaused =
      m.lastUserAt === undefined || m.monoClock - m.lastUserAt >= REFUSED_BURST_PAUSE_MS;
    advanceBurstIfPaused(m);

    const id = m.nextTokenId++;
    const token = `[u${id}]`;
    const initialStartup = !m.hasEverBeenReady && m.hostUp && !m.holdInputWhileConnecting;
    m.typed.push({
      id,
      token,
      burstId: m.currentBurstId,
      at: m.monoClock,
      initialStartup,
    });
    m.lastUserAt = m.monoClock;

    const sentBefore = r.sent.length;
    const warningsBefore = r.warnings.length;
    if (this.viaReadOnlyDrop) {
      pty.reportDroppedInput(token);
    } else {
      pty.sendInput(token);
    }

    // I-3 & I-6: when ready + host up and paused >= 1 s since last user input, token MUST land now.
    if (!this.viaReadOnlyDrop && r.session.status === 'ready' && m.hostUp && wasPaused) {
      expect(r.sent.length).toBe(sentBefore + 1);
      expect(r.sent[sentBefore]).toBe(token);
    }

    // I-5: initial local startup on a non-holding pane emits no warning.
    if (initialStartup && !this.viaReadOnlyDrop) {
      expect(r.warnings.length).toBe(warningsBefore);
    }

    assertHistoryInvariants(m, r);
  }
  toString() {
    return this.viaReadOnlyDrop ? 'DropWhileReadOnly' : 'TypeUser';
  }
}

class SendCtrlCCmd implements fc.AsyncCommand<SpecModel, Real> {
  check(): boolean {
    return true;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    const pty = r.session.pty as unknown as { sendInput(data: string): void } | null;
    if (!pty) return;
    const sentBefore = r.sent.length;
    pty.sendInput('\x03');
    if (r.session.status === 'ready' && m.hostUp) {
      // Ctrl+C on a ready writable PTY always goes through and starts a fresh burst.
      expect(r.sent.length).toBe(sentBefore + 1);
      expect(r.sent[sentBefore]).toBe('\x03');
      m.currentBurstId += 1;
      m.lastUserAt = undefined;
    } else {
      advanceBurstIfPaused(m);
      m.lastUserAt = m.monoClock;
    }
    assertHistoryInvariants(m, r);
  }
  toString() {
    return 'SendCtrlC';
  }
}

class SendEscapeCmd implements fc.AsyncCommand<SpecModel, Real> {
  check(): boolean {
    return true;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    const pty = r.session.pty as unknown as { sendInput(data: string): void } | null;
    if (!pty) return;
    // I-4: Escape reaches the PTY iff canAcceptUserInput() is true right beforehand.
    const expectedAccepted = r.session.canAcceptUserInput();
    const sentBefore = r.sent.length;
    pty.sendInput('\x1b');
    if (expectedAccepted) {
      expect(r.sent.length).toBe(sentBefore + 1);
      expect(r.sent[sentBefore]).toBe('\x1b');
    } else {
      expect(r.sent.length).toBe(sentBefore);
    }
    advanceBurstIfPaused(m);
    m.lastUserAt = m.monoClock;
    assertHistoryInvariants(m, r);
  }
  toString() {
    return 'SendEscape';
  }
}

class TerminalReplyCmd implements fc.AsyncCommand<SpecModel, Real> {
  check(): boolean {
    return true;
  }
  async run(m: SpecModel, r: Real): Promise<void> {
    const pty = r.session.pty as unknown as { sendInput(data: string): void } | null;
    if (!pty) return;
    const sentBefore = r.sent.length;
    const warningsBefore = r.warnings.length;
    pty.sendInput(FOCUS_IN);
    // Terminal replies never emit refusal warnings and are only sent when ready + host up.
    expect(r.warnings.length).toBe(warningsBefore);
    if (r.session.status === 'ready' && m.hostUp) {
      expect(r.sent.length).toBe(sentBefore + 1);
      expect(r.sent[sentBefore]).toBe(FOCUS_IN);
    } else {
      expect(r.sent.length).toBe(sentBefore);
    }
    assertHistoryInvariants(m, r);
  }
  toString() {
    return 'TerminalReply';
  }
}

const commandArb = fc.commands(
  [
    fc.constant(new ConnectCmd()),
    fc.constant(new ResolveAttachCmd()),
    fc.constant(new FailAttachCmd()),
    fc.constant(new HostToggleCmd(false)),
    fc.constant(new HostToggleCmd(true)),
    fc.constant(new ReattachCmd()),
    fc
      .oneof(
        fc.integer({ min: 1, max: 300 }),
        fc.constant(REFUSED_BURST_PAUSE_MS - 1),
        fc.constant(REFUSED_BURST_PAUSE_MS),
        fc.integer({ min: REFUSED_BURST_PAUSE_MS + 1, max: 5_000 })
      )
      .map((delta) => new TickCmd(delta)),
    fc.integer({ min: 1_000, max: 120_000 }).map((jump) => new WallClockBackwardCmd(jump)),
    fc.constant(new TypeUserCmd(false)),
    fc.constant(new TypeUserCmd(true)),
    fc.constant(new SendCtrlCCmd()),
    fc.constant(new SendEscapeCmd()),
    fc.constant(new TerminalReplyCmd()),
  ],
  { maxCommands: 45 }
);

describe('PtySession refused-burst guard property', () => {
  it('preserves burst isolation, liveness, Escape consistency, and monotonic timing under arbitrary schedules', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), commandArb, async (holdInputWhileConnecting, cmds) => {
        const sent: string[] = [];
        const warnings: HeldInputRefusal[] = [];
        const gates: Array<ReturnType<typeof deferred<void>>> = [];

        const real: Real = {
          session: null as unknown as PtySession,
          hostUp: true,
          monoClock: 10_000,
          wallClock: 1_700_000_000_000,
          gates,
          sent,
          warnings,
          dateSpy: vi.spyOn(Date, 'now').mockImplementation(() => real.wallClock),
          perfSpy: vi.spyOn(performance, 'now').mockImplementation(() => real.monoClock),
        };

        real.session = new PtySession(
          'prop-session',
          async () => {
            const gate = deferred<void>();
            gates.push(gate);
            await gate.promise;
          },
          undefined,
          undefined,
          {
            connect: () => () => {},
            sendInput: (data) => sent.push(data),
          },
          () => real.hostUp,
          {
            holdInputWhileConnecting,
            onInputRefused: (reason) => warnings.push(reason),
          }
        );

        const model: SpecModel = {
          holdInputWhileConnecting,
          hostUp: true,
          hasEverBeenReady: false,
          monoClock: 10_000,
          nextTokenId: 1,
          currentBurstId: 1,
          lastUserAt: undefined,
          typed: [],
          lastDeliveredIndex: -1,
          deliveredIds: new Set(),
          burstsWithRefusal: new Set(),
          pendingAttaches: 0,
        };

        try {
          await fc.asyncModelRun(() => ({ model, real }), cmds);
        } finally {
          for (const gate of gates.splice(0)) gate.resolve();
          real.session.dispose();
          real.dateSpy.mockRestore();
          real.perfSpy.mockRestore();
        }
      }),
      { numRuns: 200 }
    );
  });
});
