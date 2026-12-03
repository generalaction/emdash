/**
 * Property: terminal type-ahead. Keys typed while a terminal starts or re-attaches reach the
 * session once, in order, after the latest size, never across a Host outage or re-attach, and
 * never with terminal-generated replies mixed in; keys are lost only with a warning.
 *
 * Runs the real PtySession over weighted random traces of: type a key, paste a large chunk, a
 * terminal-generated reply (focus report), resize (each request a new size), connect, attach
 * succeeds, attach fails, re-attach, a Host outage (Host goes away, keys typed meanwhile are lost
 * outside the session, optionally a resize, Host returns, optionally a resize), 31 s pass; a
 * trace starts either while the terminal is starting or once it is ready. Only FrontendPty (the
 * xterm wrapper) is replaced. After each command and after a final drain (every pending attach
 * succeeds), these hold:
 *   I-1a  typed chunks reach `connector.sendInput` at most once each, in typing order;
 *   I-1b  a replay (input sent before the session is ready) is a contiguous run of typed chunks
 *         and contains no terminal-generated input;
 *   I-1c  a chunk skipped before a later sent one was reported (refusal or dropped-input warning),
 *         unless it was lost outside the session during an outage;
 *   I-1e  with no outage, failed attach, re-attach or expiry, every typed chunk is sent or a
 *         refusal was reported;
 *   I-2   a size requested while not ready does not reach the connector until the session is
 *         ready, then reaches it before the replay; and when the
 *         session becomes ready after the last resize, the last size it was sent is the last one
 *         requested;
 *   I-3   an attach that started before a re-attach request never makes the session ready;
 *   I-4   nothing typed before a Host outage or re-attach is replayed after it.
 *
 * Guards (fails when the fix is reverted; see BUGS-3.md for seeds and shrunk inputs):
 *   adcc21b8ea  keys typed while a terminal started or re-attached were dropped
 *   5f70a59dc3  terminal-generated replies were held and replayed as stray input (with c981ad3964
 *               #895 and 4abfecaea6 #383: focus reports before the agent started); held input
 *               could reach the session before its pending size
 *   fd60326d67  a stale pending size was applied after a live resize; a size-capped prefix was
 *               replayed after keys were lost
 *   dc6ceedc97  held input survived a Host outage and was replayed with a gap
 *   5fe28ae1eb  (#2243) a stale connect completion made the session ready
 */
import { deferred } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { log } from '@core/primitives/logging/browser/logger';
import type { FrontendPtyConnector } from '../../api/browser/pty/pty';
import { HELD_INPUT_MAX_CHARS, PtySession } from '../../api/browser/pty/pty-session';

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

type Op =
  | { kind: 'type' | 'typeGenerated' | 'resize' | 'connect' | 'attach' | 'fail' }
  | { kind: 'paste'; count: number }
  | { kind: 'refresh' | 'age' }
  | { kind: 'outage'; lost: number; resize: boolean; resizeAfter: boolean };

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.constant({ kind: 'type' as const }) },
  {
    weight: 4,
    arbitrary: fc.integer({ min: 1, max: 2 }).map((count) => ({ kind: 'paste' as const, count })),
  },
  { weight: 2, arbitrary: fc.constant({ kind: 'typeGenerated' as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: 'resize' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'connect' as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: 'attach' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'fail' as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: 'refresh' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'age' as const }) },
  {
    weight: 4,
    arbitrary: fc
      .tuple(fc.integer({ min: 0, max: 2 }), fc.boolean(), fc.boolean())
      .map(([lost, resize, resizeAfter]) => ({
        kind: 'outage' as const,
        lost,
        resize,
        resizeAfter,
      })),
  }
);

/** The same commands, weighted toward sizes: resizes across outages, re-attaches and attaches. */
const sizeOp: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ kind: 'resize' as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: 'attach' as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: 'refresh' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'type' as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: 'fail' as const }) },
  {
    weight: 4,
    arbitrary: fc
      .tuple(fc.integer({ min: 0, max: 1 }), fc.boolean(), fc.boolean())
      .map(([lost, resize, resizeAfter]) => ({
        kind: 'outage' as const,
        lost,
        resize,
        resizeAfter,
      })),
  }
);

const LOSSY = new Set(['outage', 'fail', 'refresh', 'age']);
const FOCUS_IN = '\x1b[I';
/** A paste close to the hold cap, so a second paste, or one after typing, hits it. */
const PASTE_FILL = 'p'.repeat(HELD_INPUT_MAX_CHARS - 200);

function describeOp(o: Op): string {
  if (o.kind === 'outage') {
    return `outage(${o.lost}${o.resize ? ',resize' : ''}${o.resizeAfter ? ',then resize' : ''})`;
  }
  return o.kind === 'paste' ? `paste×${o.count}` : o.kind;
}

class Run {
  readonly sent: Array<{ data: string; replay: boolean; step: number }> = [];
  readonly reported: number[] = [];
  /** Refusals the session announced to the user (caps, gaps), as opposed to log lines. */
  readonly refusals: number[] = [];
  readonly gates: Array<{ gate: ReturnType<typeof deferred<void>>; epoch: number }> = [];
  readonly typedAt = new Map<number, number>();
  readonly lost = new Set<number>();
  readonly violations: string[] = [];
  /** Steps at which held input stopped being replayable: Host outages and re-attaches. */
  private readonly cuts: number[] = [];
  private refreshes = 0;
  private nextChunk = 0;
  private nextSize = 10;
  private clock = 0;
  private hostUp = true;
  private requestedSize: number | null = null;
  private lastSentSize: number | null = null;
  private resizePending = false;
  private lastResizeStep = -1;
  private inResize = false;
  private lastReadyStep = -1;
  step = 0;
  readonly session: PtySession;

  constructor() {
    vi.mocked(log.warn).mockImplementation(() => {
      this.reported.push(this.step);
    });
    this.session = new PtySession(
      'terminal-1',
      undefined,
      undefined,
      undefined,
      {
        connect: async () => {
          const gate = deferred<void>();
          this.gates.push({ gate, epoch: this.refreshes });
          await gate.promise;
          return () => {};
        },
        sendInput: (data) => {
          const replay = this.session.status !== 'ready';
          if (replay && this.resizePending) {
            this.violations.push('held input sent before the pending size');
          }
          if (replay && data.includes('\x1b')) {
            this.violations.push('terminal-generated input inside a replay');
          }
          this.sent.push({ data, replay, step: this.step });
        },
        resize: (cols) => {
          if (this.inResize && this.session.status !== 'ready') {
            this.violations.push('a resize reached a session that is not ready');
          }
          this.resizePending = false;
          this.lastSentSize = cols;
        },
      },
      () => this.hostUp,
      {
        holdInputWhileConnecting: true,
        onInputRefused: () => {
          this.reported.push(this.step);
          this.refusals.push(this.step);
        },
        now: () => this.clock,
      }
    );
  }

  async settle(): Promise<void> {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  }

  private pty(): { sendInput(d: string): void; resizeBackend(c: number, r: number): void } | null {
    return this.session.pty as never;
  }

  private typeChunk(fill = ''): void {
    const pty = this.pty();
    if (!pty) return;
    const id = this.nextChunk++;
    this.typedAt.set(id, this.step);
    pty.sendInput(`[u${id}]${fill}`);
  }

  private resize(): void {
    const pty = this.pty();
    if (!pty) return;
    const size = this.nextSize++;
    this.requestedSize = size;
    this.lastResizeStep = this.step;
    if (this.session.status !== 'ready' || !this.hostUp) this.resizePending = true;
    this.inResize = true;
    try {
      pty.resizeBackend(size, 40);
    } finally {
      this.inResize = false;
    }
  }

  async apply(o: Op): Promise<void> {
    this.step += 1;
    const wasReady = this.session.status === 'ready';
    switch (o.kind) {
      case 'type':
        this.typeChunk();
        break;
      case 'paste':
        for (let i = 0; i < o.count; i += 1) this.typeChunk(PASTE_FILL);
        break;
      case 'typeGenerated':
        this.pty()?.sendInput(FOCUS_IN);
        break;
      case 'resize':
        this.resize();
        break;
      case 'connect':
        void this.session.connect().catch(() => {});
        break;
      case 'attach': {
        const next = this.gates.shift();
        next?.gate.resolve();
        await this.settle();
        if (next && next.epoch < this.refreshes && this.session.status === 'ready') {
          this.violations.push('a stale attach made the session ready');
        }
        break;
      }
      case 'fail':
        this.gates.shift()?.gate.reject(new Error('attach failed'));
        break;
      case 'refresh':
        if (this.session.status === 'connecting' && this.hostUp) this.refreshes += 1;
        this.cuts.push(this.step);
        void this.session.refreshAttachment().catch(() => {});
        break;
      case 'outage':
        this.hostUp = false;
        this.cuts.push(this.step);
        this.session.interruptHeldInput();
        await this.settle();
        for (let i = 0; i < o.lost; i += 1) {
          // Keys typed while the Host is away never reach this session.
          const id = this.nextChunk++;
          this.typedAt.set(id, this.step);
          this.lost.add(id);
        }
        if (o.resize) this.resize();
        this.hostUp = true;
        this.session.resumeIfRequested();
        await this.settle();
        if (o.resizeAfter) this.resize();
        break;
      case 'age':
        this.clock += 31_000;
        break;
    }
    await this.settle();
    if (!wasReady && this.session.status === 'ready') this.lastReadyStep = this.step;
  }

  /** Every pending attach succeeds, so whatever is held is released. */
  async drain(): Promise<void> {
    for (let i = 0; i < 6 && this.gates.length > 0; i += 1) await this.apply({ kind: 'attach' });
  }

  check(where: string, final: boolean): void {
    expect(this.violations, where).toEqual([]);
    const sentIds: Array<{ id: number; step: number }> = [];
    for (const s of this.sent) {
      const ids = [...s.data.matchAll(/\[u(\d+)\]/g)].map((m) => Number(m[1]));
      if (s.replay) {
        // I-1b: a replay is a contiguous run of typed chunks.
        for (let i = 1; i < ids.length; i += 1) {
          expect(ids[i], `${where}: replay is not contiguous`).toBe(ids[i - 1]! + 1);
        }
        // I-4: nothing typed before an outage or re-attach is replayed after it.
        for (const id of ids) {
          const typed = this.typedAt.get(id)!;
          const crossed = this.cuts.some((cut) => typed < cut && cut <= s.step);
          expect(crossed, `${where}: u${id} replayed across an outage or re-attach`).toBe(false);
        }
      }
      for (const id of ids) sentIds.push({ id, step: s.step });
    }
    // I-1a: each at most once, in typing order.
    for (let i = 1; i < sentIds.length; i += 1) {
      expect(sentIds[i]!.id, `${where}: out of order or repeated`).toBeGreaterThan(
        sentIds[i - 1]!.id
      );
    }
    // I-1c: a skipped chunk was reported before the next sent chunk went out.
    const sent = new Set(sentIds.map((s) => s.id));
    for (const later of sentIds) {
      for (let skipped = 0; skipped < later.id; skipped += 1) {
        if (sent.has(skipped) || this.lost.has(skipped)) continue;
        const typed = this.typedAt.get(skipped)!;
        const reported = this.reported.some((at) => at >= typed && at <= later.step);
        expect(reported, `${where}: u${skipped} lost silently before u${later.id}`).toBe(true);
      }
    }
    // I-2 (second half): when the session becomes ready after the last resize, the PTY has the
    // last size requested. (A Host that returns while the session stays ready is a separate,
    // live defect: see pty-session-type-ahead.counterexample.test.ts on the counterexample branch.)
    if (
      final &&
      this.session.status === 'ready' &&
      this.requestedSize !== null &&
      this.lastReadyStep > this.lastResizeStep
    ) {
      expect(this.lastSentSize, `${where}: stale size after reconnect`).toBe(this.requestedSize);
    }
  }
}

async function runTrace(ops: readonly Op[], startReady: boolean): Promise<void> {
  const run = new Run();
  const where = `trace${startReady ? ' (from ready)' : ''}: ${ops.map(describeOp).join(' ')}`;
  try {
    await run.apply({ kind: 'connect' });
    if (startReady) await run.apply({ kind: 'attach' });
    for (const o of ops) {
      await run.apply(o);
      run.check(where, false);
    }
    await run.drain();
    run.check(where, true);
    // I-1e: nothing is lost when nothing went wrong, unless a refusal was reported.
    if (!ops.some((o) => LOSSY.has(o.kind)) && run.session.status === 'ready') {
      const all = run.sent.map((s) => s.data).join('');
      for (const id of run.typedAt.keys()) {
        if (all.includes(`[u${id}]`)) continue;
        expect(run.refusals.length > 0, `${where}: u${id} lost without a refusal`).toBe(true);
      }
    }
  } finally {
    run.session.destroy();
    for (const { gate } of run.gates) gate.resolve();
    await run.settle();
  }
}

describe('PtySession type-ahead (property)', () => {
  it('delivers typed keys once, in order, after the size, never across an outage', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 48 }), fc.boolean(), async (ops, startReady) => {
        await runTrace(ops, startReady);
      })
    );
  });

  it('gives the PTY the last requested size whenever the session becomes ready', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(sizeOp, { maxLength: 24 }),
        fc.boolean(),
        async (ops, startReady) => {
          await runTrace(ops, startReady);
        }
      )
    );
  });
});
