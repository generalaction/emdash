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

/** Message kinds the peer answers with a `result` carrying the same id. */
const REQUEST_KINDS = new Set<WireMessage['kind']>(['call', 'snapshot', 'attach']);

/**
 * Liveness evidence for one physical Wire channel. All times come from the supervisor's clock,
 * which is monotonic in production, so wall-clock corrections cannot stretch or shrink a budget.
 *
 * It tracks the ids of requests outstanding on this channel: added when a request is posted,
 * removed when its `result` arrives or when the request is withdrawn (Wire posts `cancel` on a
 * timeout or cancellation). The unanswered streak runs only while at least one request is
 * outstanding: it starts when the set becomes non-empty and clears when it empties.
 *
 * Only a result for an outstanding request is an answer. It restarts the streak for whatever is
 * still outstanding: the peer is demonstrably processing requests, so a slow request does not
 * count against it while others are answered. A result whose id is not outstanding (its request
 * timed out or was cancelled, or it was never sent on this channel) answers nothing; like pushed
 * updates and partial frames, it only proves bytes are arriving.
 *
 * The evidence knows nothing about Host recovery; the supervisor applies the budgets. Each
 * physical channel to a Host gets its own instance.
 */
export class ChannelLivenessEvidence {
  private readonly outstanding = new Set<string>();
  private lastInboundAt: number;
  private streakStartedAt: number | undefined;
  /** Bytes heard before this do not count as fresh: the channel's install time, or the last resume. */
  private floor: number;
  private heardSinceFloor = true;
  private answeredAt: number;

  constructor(
    private readonly clock: Clock,
    /** Called on every inbound message or byte; keep it cheap. */
    private readonly onInbound?: () => void,
    /** Called when the unanswered streak starts or restarts while requests are outstanding. */
    private readonly onStreakStarted?: () => void
  ) {
    const now = clock.now();
    this.lastInboundAt = now;
    this.floor = now;
    this.answeredAt = now;
  }

  requestSent(id: string): void {
    this.outstanding.add(id);
    if (this.streakStartedAt !== undefined) return;
    this.streakStartedAt = this.clock.now();
    this.onStreakStarted?.();
  }

  /** The request was cancelled or timed out locally; it no longer awaits an answer. */
  requestWithdrawn(id: string): void {
    if (!this.outstanding.delete(id)) return;
    if (this.outstanding.size === 0) this.streakStartedAt = undefined;
  }

  inbound(): void {
    this.lastInboundAt = this.clock.now();
    this.heardSinceFloor = true;
    this.onInbound?.();
  }

  /** A `result` frame arrived. Only one for an outstanding request counts as an answer. */
  result(id: string): void {
    this.inbound();
    if (!this.outstanding.delete(id)) return;
    const now = this.clock.now();
    this.answeredAt = now;
    if (this.outstanding.size === 0) {
      this.streakStartedAt = undefined;
      return;
    }
    this.streakStartedAt = now;
    this.onStreakStarted?.();
  }

  /** Requests posted on this channel and neither answered nor withdrawn. */
  get outstandingRequests(): number {
    return this.outstanding.size;
  }

  /** When any request on this channel was last answered (its install counts as an answer). */
  get lastAnsweredAt(): number {
    return this.answeredAt;
  }

  /**
   * Bytes heard before now no longer vouch for the channel, as after a suspend or a long
   * scheduling gap. `excludeMs` (time the machine was known to be suspended) is taken off the
   * current unanswered streak; nothing else is, so awake time always counts against the budget and
   * repeated calls cannot postpone it.
   */
  markUncertain(excludeMs = 0): void {
    const now = this.clock.now();
    this.floor = now;
    this.heardSinceFloor = false;
    if (this.streakStartedAt !== undefined && excludeMs > 0) {
      this.streakStartedAt = Math.min(now, this.streakStartedAt + excludeMs);
    }
  }

  /** True when any byte arrived after the last `markUncertain()` (or none was ever called). */
  get heardSinceUncertain(): boolean {
    return this.heardSinceFloor;
  }

  assess(budgets: LivenessBudgets): LivenessVerdict {
    if (this.streakStartedAt === undefined) return { kind: 'idle' };
    const now = this.clock.now();
    const unansweredForMs = Math.max(0, now - this.streakStartedAt);
    // Silence counts from the latest fresh byte, but never from before the streak or the floor.
    const lastHeard = this.heardSinceFloor ? this.lastInboundAt : -Infinity;
    const silentForMs = Math.max(0, now - Math.max(lastHeard, this.streakStartedAt, this.floor));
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
 * Wraps one physical transport so every request posted, every withdrawal (`cancel`) and every
 * message or byte received on it feeds `evidence`. Pass the physical transport itself, never a
 * wrapper that can switch channels: evidence belongs to one channel and generation. `stop()`
 * releases the inbound listeners; the wrapper forwards everything else.
 */
export function observeChannel(
  transport: WireTransport,
  evidence: ChannelLivenessEvidence
): { transport: WireTransport; stop: Unsubscribe } {
  const stopMessages = transport.onMessage((message) => {
    if (message.kind === 'result') evidence.result(message.id);
    else evidence.inbound();
  });
  const stopActivity = transport.onActivity?.(() => evidence.inbound());
  return {
    transport: {
      ...transport,
      post(message) {
        if (message.kind === 'cancel') evidence.requestWithdrawn(message.id);
        const request = REQUEST_KINDS.has(message.kind) && 'id' in message ? message.id : undefined;
        // Recorded before posting: an in-process peer may answer synchronously.
        if (request !== undefined) evidence.requestSent(request);
        try {
          transport.post(message);
        } catch (error) {
          // Never sent, so nothing awaits an answer from the peer.
          if (request !== undefined) evidence.requestWithdrawn(request);
          throw error;
        }
      },
    },
    stop: () => {
      stopMessages();
      stopActivity?.();
    },
  };
}
