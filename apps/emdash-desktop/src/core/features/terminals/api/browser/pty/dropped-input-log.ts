import { log } from '@core/primitives/logging/browser/logger';

/**
 * Counts terminal input dropped because its Host was unavailable (no usable connection
 * generation), and reports each such episode once, with totals, when input flows again. It does
 * not hold or replay keystrokes; it only makes the loss visible in the log.
 */
export class DroppedInputLog {
  private chunks = 0;
  private chars = 0;
  private since: number | undefined;

  constructor(
    private readonly message: string,
    private readonly fields: Record<string, unknown>,
    private readonly now: () => number = Date.now
  ) {}

  dropped(data: string): void {
    this.since ??= this.now();
    this.chunks += 1;
    this.chars += data.length;
  }

  /** Input can be sent again (or the session is closing): report the episode, if any. */
  flush(): void {
    if (this.chunks === 0) return;
    log.warn(this.message, {
      ...this.fields,
      droppedChunks: this.chunks,
      droppedChars: this.chars,
      durationMs: this.now() - (this.since ?? this.now()),
    });
    this.chunks = 0;
    this.chars = 0;
    this.since = undefined;
  }
}

/** At most one failed-input summary line per pane per this window. */
const FAILED_INPUT_WINDOW_MS = 30_000;

/**
 * Rate-limits warnings for input calls that failed or could not be confirmed during
 * an outage: a plain limiter with no timers and no pending tracking. The first
 * failure of a window writes one line with the counts since the previous line;
 * `flush()` writes the remainder. Every failure is counted exactly once, so the
 * reported counts sum to the number of failures. A failed reply does not prove the
 * input never reached the remote side, so lines record unconfirmed calls rather
 * than claiming confirmed loss.
 */
export class FailedInputLog {
  private calls = 0;
  private chars = 0;
  private since: number | undefined;
  private firstError: unknown;
  private lastLineAt: number | undefined;

  constructor(
    private readonly message: string,
    private readonly fields: Record<string, unknown>,
    private readonly now: () => number = Date.now
  ) {}

  async track(
    data: string,
    send: () => Promise<{ success: true } | { success: false; error: unknown } | undefined>
  ): Promise<void> {
    try {
      const result = await send();
      if (!result) return;

      if (!result.success) this.failed(data, result.error);
    } catch (error) {
      this.failed(data, error);
    }
  }

  failed(data: string, error: unknown): void {
    if (this.calls === 0) {
      this.since = this.now();
      this.firstError = error;
    }
    this.calls += 1;
    this.chars += data.length;
    if (this.lastLineAt === undefined || this.now() - this.lastLineAt >= FAILED_INPUT_WINDOW_MS) {
      this.write();
    }
  }

  /** The pane recovered or is closing: report whatever is left, once. */
  flush(): void {
    if (this.calls > 0) this.write();
  }

  private write(): void {
    log.warn(this.message, {
      ...this.fields,
      failedCalls: this.calls,
      failedChars: this.chars,
      durationMs: this.now() - (this.since ?? this.now()),
      error: this.firstError,
    });
    this.lastLineAt = this.now();
    this.calls = 0;
    this.chars = 0;
    this.since = undefined;
    this.firstError = undefined;
  }
}
