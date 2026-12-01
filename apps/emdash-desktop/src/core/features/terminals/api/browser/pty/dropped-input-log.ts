import { log } from '@core/primitives/logging/browser/logger';

// When Host status has not changed, allow a brief quiet period after an acknowledged send.
const INPUT_RECOVERY_QUIET_MS = 1_000;

export type InputSendResult = { success: true } | { success: false; error: unknown } | undefined;

/**
 * One accumulator for a pane's lost-input reporting: input dropped before dispatch
 * (Host unavailable, read-only pane) and input calls that failed or could not be
 * confirmed during an outage. Each kind reports once per episode with totals when
 * input flows again (or the pane closes), never one line per keystroke. It does not
 * hold or replay keystrokes; it only makes the loss visible in the log. A failed
 * reply does not prove the input never reached the remote side, so failed calls are
 * recorded as unconfirmed rather than confirmed loss.
 */
export class InputEpisodeLog {
  private droppedChunks = 0;
  private droppedChars = 0;
  private droppedSince: number | undefined;
  private failedCalls = 0;
  private failedChars = 0;
  private failedSince: number | undefined;
  private firstError: unknown;
  private pending = 0;
  private flushWhenIdle = false;
  private dispatchSeq = 0;
  private lastFailedSeq = 0;
  private lastSuccessSeq = 0;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryReady = false;

  constructor(
    private readonly messages: { dropped?: string; failed?: string },
    private readonly fields: Record<string, unknown>,
    private readonly now: () => number = Date.now
  ) {}

  dropped(data: string): void {
    this.droppedSince ??= this.now();
    this.droppedChunks += 1;
    this.droppedChars += data.length;
  }

  /**
   * Runs one input send and folds its outcome into the failed-call episode. A send
   * that resolves `undefined` was never dispatched (e.g. its connection generation
   * went away); that rare drop is reported through `onNotDispatched` so callers can
   * count it with their other dropped input.
   */
  async track(
    data: string,
    send: () => Promise<InputSendResult>,
    onNotDispatched?: () => void
  ): Promise<void> {
    const seq = ++this.dispatchSeq;
    this.pending += 1;
    try {
      const result = await send();
      if (!result) {
        onNotDispatched?.();
        return;
      }
      if (!result.success) {
        this.failedRecorded(data, result.error, seq);
        return;
      }
      this.lastSuccessSeq = Math.max(this.lastSuccessSeq, seq);
      // Arm the quiet period on a success newer than every failure so far; a
      // failure completing later but dispatched earlier does not cancel it.
      if (
        this.failedCalls > 0 &&
        seq > this.lastFailedSeq &&
        !this.flushWhenIdle &&
        !this.recoveryTimer
      ) {
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = undefined;
          this.recoveryReady = true;
          if (this.pending === 0) this.flush();
        }, INPUT_RECOVERY_QUIET_MS);
      }
    } catch (error) {
      this.failedRecorded(data, error, seq);
    } finally {
      this.pending -= 1;
      if (this.pending === 0 && (this.flushWhenIdle || this.recoveryReady)) this.flush();
    }
  }

  failed(data: string, error: unknown): void {
    this.failedRecorded(data, error, ++this.dispatchSeq);
  }

  private failedRecorded(data: string, error: unknown, seq: number): void {
    // A failure dispatched before the latest success is stale news about the
    // outage that success already ended; it still counts, but must not cancel
    // the quiet period that success armed.
    if (seq > this.lastSuccessSeq) this.cancelRecovery();
    this.lastFailedSeq = Math.max(this.lastFailedSeq, seq);
    if (this.failedCalls === 0) {
      this.failedSince = this.now();
      this.firstError = error;
    }
    this.failedCalls += 1;
    this.failedChars += data.length;
  }

  private cancelRecovery(): void {
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    this.recoveryReady = false;
  }

  /** Input can be sent again (or the pane is closing): report each episode once. */
  flush(): void {
    this.cancelRecovery();
    // Only an existing episode may defer its report until sends settle; arming
    // on an empty log would report the NEXT failure the moment it lands.
    this.flushWhenIdle = this.pending > 0 && (this.droppedChunks > 0 || this.failedCalls > 0);
    if (this.flushWhenIdle) return;
    if (this.droppedChunks > 0 && this.messages.dropped) {
      log.warn(this.messages.dropped, {
        ...this.fields,
        droppedChunks: this.droppedChunks,
        droppedChars: this.droppedChars,
        durationMs: this.now() - (this.droppedSince ?? this.now()),
      });
    }
    this.droppedChunks = 0;
    this.droppedChars = 0;
    this.droppedSince = undefined;
    if (this.failedCalls > 0 && this.messages.failed) {
      log.warn(this.messages.failed, {
        ...this.fields,
        failedCalls: this.failedCalls,
        failedChars: this.failedChars,
        durationMs: this.now() - (this.failedSince ?? this.now()),
        error: this.firstError,
      });
    }
    this.failedCalls = 0;
    this.failedChars = 0;
    this.failedSince = undefined;
    this.firstError = undefined;
  }
}
