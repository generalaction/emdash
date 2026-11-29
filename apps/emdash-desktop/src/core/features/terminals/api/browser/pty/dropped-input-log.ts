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
