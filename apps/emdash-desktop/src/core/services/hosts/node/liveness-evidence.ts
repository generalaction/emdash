import type { Unsubscribe } from '@emdash/shared';
import type { Clock } from '@emdash/shared/scheduling';
import type { WireMessage, WireTransport } from '@emdash/wire/rpc';

/** How much silence and how much unanswered traffic a Host channel tolerates. */
export type LivenessBudgets = {
  /** No inbound bytes for this long while a request awaits an answer: the link is dead. */
  silenceBudgetMs: number;
  /** No answer to any request for this long, even while bytes arrive: the server is wedged. */
  unansweredBudgetMs: number;
};

export const DEFAULT_LIVENESS_BUDGETS: LivenessBudgets = {
  silenceBudgetMs: 30_000,
  unansweredBudgetMs: 60_000,
};

export type LivenessVerdict =
  /** No request is waiting for an answer, so there is nothing to hold against the channel. */
  | { kind: 'idle' }
  /** Requests are waiting, within both budgets. */
  | { kind: 'pending'; silentForMs: number; unansweredForMs: number }
  | { kind: 'silent'; silentForMs: number; unansweredForMs: number }
  | { kind: 'unanswered'; silentForMs: number; unansweredForMs: number };

/** Message kinds the peer answers with a `result`. */
const REQUEST_KINDS = new Set<WireMessage['kind']>(['call', 'snapshot', 'attach']);

/**
 * Liveness evidence for one physical Wire channel. It records two clocks: when bytes last
 * arrived, and the start of the current unanswered streak (the first request sent after the
 * most recent answer). Any `result` is an answer, whichever request it belongs to: it shows the
 * peer is processing requests, so older slow requests no longer count against it. Pushed updates
 * and other inbound bytes prove the channel is alive but never answer anything.
 *
 * The evidence knows nothing about Host recovery; the supervisor applies the budgets. A second
 * channel to the same Host can keep its own instance.
 */
export class ChannelLivenessEvidence {
  private lastInboundAt: number;
  private streakStartedAt: number | undefined;
  /** Evidence older than this does not count: the channel's install time, or the last resume. */
  private floor: number;
  private heardSinceFloor = true;
  private answeredAt: number;

  constructor(
    private readonly clock: Clock,
    /** Called on every inbound message or byte; keep it cheap. */
    private readonly onInbound?: () => void,
    /** Called when a request starts waiting with no unanswered request before it. */
    private readonly onStreakStarted?: () => void
  ) {
    const now = clock.now();
    this.lastInboundAt = now;
    this.floor = now;
    this.answeredAt = now;
  }

  requestSent(): void {
    if (this.streakStartedAt !== undefined) return;
    this.streakStartedAt = this.clock.now();
    this.onStreakStarted?.();
  }

  inbound(): void {
    this.lastInboundAt = this.clock.now();
    this.heardSinceFloor = true;
    this.onInbound?.();
  }

  answered(): void {
    this.inbound();
    this.answeredAt = this.clock.now();
    this.streakStartedAt = undefined;
  }

  /** When any request on this channel was last answered (its install counts as an answer). */
  get lastAnsweredAt(): number {
    return this.answeredAt;
  }

  /** Discards evidence gathered before now, as after a suspend or a long scheduling gap. */
  markUncertain(): void {
    this.floor = this.clock.now();
    this.heardSinceFloor = false;
  }

  /** True when any byte arrived after the last `markUncertain()` (or none was ever called). */
  get heardSinceUncertain(): boolean {
    return this.heardSinceFloor;
  }

  assess(budgets: LivenessBudgets): LivenessVerdict {
    if (this.streakStartedAt === undefined) return { kind: 'idle' };
    const now = this.clock.now();
    const since = Math.max(this.streakStartedAt, this.floor);
    const unansweredForMs = Math.max(0, now - since);
    const lastHeard = this.heardSinceFloor ? this.lastInboundAt : -Infinity;
    const silentForMs = Math.max(0, now - Math.max(lastHeard, since));
    if (silentForMs >= budgets.silenceBudgetMs) {
      return { kind: 'silent', silentForMs, unansweredForMs };
    }
    if (unansweredForMs >= budgets.unansweredBudgetMs) {
      return { kind: 'unanswered', silentForMs, unansweredForMs };
    }
    return { kind: 'pending', silentForMs, unansweredForMs };
  }
}

/**
 * Wraps a physical transport so every request posted and every message or byte received on it
 * feeds `evidence`. `stop()` releases the inbound listeners; the wrapper forwards everything else.
 */
export function observeChannel(
  transport: WireTransport,
  evidence: ChannelLivenessEvidence
): { transport: WireTransport; stop: Unsubscribe } {
  const stopMessages = transport.onMessage((message) => {
    if (message.kind === 'result') evidence.answered();
    else evidence.inbound();
  });
  const stopActivity = transport.onActivity?.(() => evidence.inbound());
  return {
    transport: {
      ...transport,
      post(message) {
        if (REQUEST_KINDS.has(message.kind)) evidence.requestSent();
        transport.post(message);
      },
    },
    stop: () => {
      stopMessages();
      stopActivity?.();
    },
  };
}
