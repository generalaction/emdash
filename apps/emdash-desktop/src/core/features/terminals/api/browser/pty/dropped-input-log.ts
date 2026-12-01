import type { PtyInputOutcome } from '@core/features/terminals/api/browser/pty/pty';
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
  private pending = 0;
  private flushWhenIdle = false;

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

  async track(data: string, send: Promise<PtyInputOutcome>): Promise<void> {
    this.pending += 1;
    try {
      const outcome = await send;
      if (outcome === 'dropped') this.dropped(data);
      if (outcome === 'sent') this.flush();
    } finally {
      this.pending -= 1;
      if (this.pending === 0 && this.flushWhenIdle) this.flush();
    }
  }

  /** Input can be sent again (or the session is closing): report the episode, if any. */
  flush(): void {
    // Only an existing episode may defer its report until sends settle; arming
    // on an empty log would report the NEXT failure the moment it lands.
    this.flushWhenIdle = this.pending > 0 && this.chunks > 0;
    if (this.flushWhenIdle) return;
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

// When Host status has not changed, allow a brief quiet period after an acknowledged send.
const INPUT_RECOVERY_QUIET_MS = 1_000;

/**
 * Rate-limits warnings for terminal/TUI input calls whose RPC failed or rejected during an outage,
 * reporting one summary line per episode per pane instead of one line per keystroke. A failed
 * reply does not prove the input never reached the remote side, so the log records unconfirmed
 * calls rather than claiming confirmed loss.
 */
export class FailedInputLog {
  private calls = 0;
  private chars = 0;
  private since: number | undefined;
  private pending = 0;
  private flushWhenIdle = false;
  private firstError: unknown;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryReady = false;

  constructor(
    private readonly message: string,
    private readonly fields: Record<string, unknown>,
    private readonly now: () => number = Date.now
  ) {}

  async track(
    data: string,
    send: () => Promise<{ success: true } | { success: false; error: unknown } | undefined>
  ): Promise<PtyInputOutcome> {
    const failedCalls = this.calls;
    this.pending += 1;
    try {
      const result = await send();
      if (!result) return 'dropped';
      if (!result.success) {
        this.failed(data, result.error);
        return 'unconfirmed';
      }
      // A reply to an older write can arrive during the same outage. A newer success
      // starts the quiet period, which any further failure will cancel.
      if (failedCalls > 0 && this.calls === failedCalls) {
        this.recoveryTimer ??= setTimeout(() => {
          this.recoveryTimer = undefined;
          this.recoveryReady = true;
          if (this.pending === 0) this.flush();
        }, INPUT_RECOVERY_QUIET_MS);
      }
      return 'sent';
    } catch (error) {
      this.failed(data, error);
      return 'unconfirmed';
    } finally {
      this.pending -= 1;
      if (this.pending === 0 && (this.flushWhenIdle || this.recoveryReady)) this.flush();
    }
  }

  failed(data: string, error: unknown): void {
    this.cancelRecovery();
    if (this.calls === 0) {
      this.since = this.now();
      this.firstError = error;
    }
    this.calls += 1;
    this.chars += data.length;
  }

  private cancelRecovery(): void {
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.recoveryReady = false;
  }

  /** The pane recovered or is closing: report the failure episode after outstanding sends. */
  flush(): void {
    this.cancelRecovery();
    // Only an existing episode may defer its report until sends settle; arming
    // on an empty log would report the NEXT failure the moment it lands.
    this.flushWhenIdle = this.pending > 0 && this.calls > 0;
    if (this.flushWhenIdle) return;
    if (this.calls === 0) return;
    log.warn(this.message, {
      ...this.fields,
      failedCalls: this.calls,
      failedChars: this.chars,
      durationMs: this.now() - (this.since ?? this.now()),
      error: this.firstError,
    });
    this.calls = 0;
    this.chars = 0;
    this.since = undefined;
    this.firstError = undefined;
  }
}
