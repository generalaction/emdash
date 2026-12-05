import { makeAutoObservable, onBecomeObserved, runInAction } from 'mobx';
import { DroppedInputLog } from '@core/features/terminals/api/browser/pty/dropped-input-log';
import {
  FrontendPty,
  type FrontendPtyConnector,
} from '@core/features/terminals/api/browser/pty/pty';

export type PtySessionStatus = 'disconnected' | 'connecting' | 'ready';

type PtySessionPrepareResult = void | false;

/**
 * Most characters held while a terminal starts or re-attaches: 30 s of typing at paste speed
 * (about 125 characters per second) or a pasted command of a few KB.
 */
export const HELD_INPUT_MAX_CHARS = 8_192;

/**
 * Held input is not replayed when the first held key is older than this. Remote starts take about
 * 10 s; by 30 s the user has moved on.
 */
export const HELD_INPUT_MAX_AGE_MS = 30_000;

/**
 * Quiet period after input is refused before new input is accepted as a fresh burst instead of
 * the tail of the interrupted line (#3489).
 */
export const REFUSED_BURST_PAUSE_MS = 1_000;

/**
 * Why input was refused: a hold cap (too much or too old), a gap in held input, or an unavailable
 * session.
 */
export type HeldInputRefusal = 'size' | 'age' | 'gap' | 'unavailable';

/**
 * Input the terminal generates itself rather than the user typing it: replies to queries in the
 * output (device attributes, cursor position and status reports, DECRPM, window reports, OSC and
 * DCS replies), focus in/out reports and mouse reports. xterm emits each as its own chunk. Such
 * input is never held: replayed later it would land at the prompt as stray characters.
 */
const TERMINAL_GENERATED = new RegExp(
  [
    '\\x1b\\[[?>=]?[\\d;]*c', // DA1 / DA2 / DA3 replies
    '\\x1b\\[\\??\\d+;\\d+R', // cursor position reports (also Shift/Ctrl+F3, dropped too)
    '\\x1b\\[\\??\\d*n', // status reports
    '\\x1b\\[\\??[\\d;]*\\$y', // DECRPM
    '\\x1b\\[\\d+(?:;\\d+)*t', // window reports
    '\\x1b\\][\\s\\S]*(?:\\x07|\\x1b\\\\)', // OSC replies
    '\\x1bP[\\s\\S]*\\x1b\\\\', // DCS replies
    '\\x1b\\[[IO]', // focus in / out
    '\\x1b\\[M[\\s\\S]{3}', // X10 mouse reports
    '\\x1b\\[<\\d+;\\d+;\\d+[Mm]', // SGR mouse reports
    '\\x1b\\[\\d+;\\d+;\\d+M', // URXVT mouse reports
  ]
    .map((shape) => `^${shape}$`)
    .join('|')
);

export function isTerminalGeneratedInput(data: string): boolean {
  return TERMINAL_GENERATED.test(data);
}

export type PtySessionOptions = {
  /**
   * Hold input typed while the session starts or re-attaches and send it, in order, once the
   * session is ready: terminal type-ahead. Without it such input is dropped.
   */
  holdInputWhileConnecting?: boolean;
  /** Called once per refused burst or hold refusal. */
  onInputRefused?: (reason: HeldInputRefusal) => void;
  now?: () => number;
};

export class PtySession {
  pty: FrontendPty | null = null;
  status: PtySessionStatus = 'disconnected';
  private connectPromise: Promise<void> | null = null;
  private version = 0;
  private lifetime = 0;
  private connectionRequested = false;
  /** Whether this session has reached 'ready' at least once (initial startup is not an outage). */
  private hasBeenReady = false;
  /** Input typed while the session cannot send (Host unavailable, re-attaching), per episode. */
  private readonly droppedInput: DroppedInputLog;
  /** Tail input refused after recovery while a refused burst is still active (#3489). */
  private readonly guardedInput: DroppedInputLog;
  /** Type-ahead held while connecting (in memory only; never logged). */
  private held: string[] = [];
  private heldChars = 0;
  private heldSince: number | undefined;
  private heldLastAt: number | undefined;
  /** A cap was hit or keys were lost: refuse input until ready, so a replay never has a gap. */
  private refusing = false;
  /**
   * Timestamp of the latest user input refused while unavailable or during a refused burst.
   * While new input arrives within the pause threshold, it belongs to the same interrupted burst
   * and is refused so its tail never leaks into the shell as a fragment (#3489).
   */
  private refusedBurstLastAt: number | undefined;
  /** Whether onInputRefused has already been called for the current refusal episode. */
  private refusedBurstWarned = false;
  /** The latest size requested while not ready, applied once the session is ready. */
  private pendingSize: { cols: number; rows: number } | null = null;

  constructor(
    readonly sessionId: string,
    private readonly prepare?: () => Promise<PtySessionPrepareResult>,
    private readonly onOpenFile?: (filePath: string) => void,
    private readonly onOpenExternal?: (filePath: string) => void,
    private readonly connector: FrontendPtyConnector = noopConnector(),
    private readonly canConnect: () => boolean = () => true,
    private readonly options: PtySessionOptions = {}
  ) {
    this.droppedInput = new DroppedInputLog(
      'PtySession: dropped input while the session was unavailable',
      { sessionId },
      () => this.now()
    );
    this.guardedInput = new DroppedInputLog(
      'PtySession: refused remaining typing burst after outage recovery',
      { sessionId },
      () => this.now()
    );
    makeAutoObservable<
      this,
      | 'hasBeenReady'
      | 'droppedInput'
      | 'guardedInput'
      | 'held'
      | 'heldChars'
      | 'heldSince'
      | 'heldLastAt'
      | 'refusing'
      | 'refusedBurstLastAt'
      | 'refusedBurstWarned'
      | 'pendingSize'
      | 'options'
    >(this, {
      pty: false,
      hasBeenReady: false,
      droppedInput: false,
      guardedInput: false,
      held: false,
      heldChars: false,
      heldSince: false,
      heldLastAt: false,
      refusing: false,
      refusedBurstLastAt: false,
      refusedBurstWarned: false,
      pendingSize: false,
      options: false,
    });
    // Lazy connect: auto-connects the first time any observer reads status.
    // Sessions are created at data-load time without connecting; this fires
    // when the session is first rendered as the active conversation or terminal.
    onBecomeObserved(this, 'status', () => {
      if (this.status === 'disconnected') void this.connect().catch(() => {});
    });
  }

  /**
   * The pane can show its terminal: ready, or starting / re-attaching. Keeping it mounted then
   * keeps focus in it, instead of letting keys fall on an empty pane (#3459).
   */
  get showsTerminal(): boolean {
    return this.status !== 'disconnected' && this.pty !== null;
  }

  async connect(): Promise<void> {
    this.connectionRequested = true;
    if (!this.canConnect() || this.status === 'ready') return;
    return this.reconcile();
  }

  resumeIfRequested(): void {
    if (this.status === 'ready') this.flushInputLogs();
    if (this.connectionRequested && this.status === 'disconnected') {
      // Failure remains observable and can be retried by the next Host wake or user action.
      void this.connect().catch(() => {});
    }
  }

  /** Request fresh reconciliation, including when an older attachment is still in flight. */
  async refreshAttachment(): Promise<void> {
    if (!this.connectionRequested || !this.canConnect()) return;
    // A new Host generation while holding: keys typed during the outage went nowhere.
    this.interruptHeldInput();
    this.version++;
    return this.reconcile();
  }

  /**
   * The Host became unavailable (or came back on a new generation) while input may be held. Keys
   * typed meanwhile never reach the session, so what is held could be joined to what follows:
   * discard it and refuse the rest until ready, with the one warning.
   */
  interruptHeldInput(): void {
    if (this.holdsInput() && this.held.length > 0) this.interrupt();
  }

  /** Drops held type-ahead unsent (the terminal is being closed). */
  discardHeldInput(): void {
    this.discardHeld();
    this.refusing = false;
  }

  private reconcile(): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    const lifetime = this.lifetime;
    this.status = 'connecting';
    // Create the terminal before the session can take input, so the pane can mount it while
    // starting or re-attaching.
    this.ensurePty();
    const current = () => this.lifetime === lifetime && this.connectionRequested;
    const promise = Promise.resolve()
      .then(async () => {
        while (current() && this.canConnect()) {
          const version = this.version;
          try {
            const prepared = await this.prepare?.();
            if (!current()) return;
            if (version !== this.version) continue;
            if (prepared === false || !this.canConnect()) return;
            const pty = this.ensurePty();
            await pty.connect();
            if (!current()) return;
            if (version !== this.version) continue;
            if (this.canConnect()) {
              // Size and held input go first, so nothing reacting to 'ready' can overtake them.
              const size = this.pendingSize;
              this.pendingSize = null;
              if (size) this.connector.resize?.(size.cols, size.rows);
              // Report the previous episode before held sends start a new one.
              this.flushInputLogs();
              this.releaseHeld();
              this.hasBeenReady = true;
              runInAction(() => {
                this.status = 'ready';
              });
            }
            return;
          } catch (error) {
            if (!current()) return;
            if (version !== this.version) continue;
            throw error;
          }
        }
      })
      .finally(() => {
        if (this.connectPromise !== promise) return;
        this.connectPromise = null;
        if (current() && this.status !== 'ready') {
          runInAction(() => {
            this.status = 'disconnected';
          });
          if (this.held.length > 0) {
            this.refuse('gap');
            this.refusing = false;
          } else {
            this.discardHeldInput();
          }
        }
      });
    this.connectPromise = promise;
    return promise;
  }

  private ensurePty(): FrontendPty {
    if (this.pty) return this.pty;
    const pty = new FrontendPty(this.sessionId, undefined, this.onOpenFile, this.onOpenExternal, {
      connect: (terminal) => this.connector.connect(terminal),
      sendInput: (data) => {
        if (!data) return;
        if (isTerminalGeneratedInput(data)) {
          if (this.status === 'ready' && this.canConnect()) {
            this.connector.sendInput?.(data);
          } else {
            this.droppedInput.dropped(data);
          }
          return;
        }
        const now = this.now();
        const inRefusedBurst = this.isInRefusedBurst(now);
        if (this.status === 'ready' && this.canConnect()) {
          if (data === '\x03') {
            // Deliberate Ctrl+C on a writable, ready PTY ends a refused burst.
            this.clearRefusedBurst();
            this.send(data);
            return;
          }
          if (inRefusedBurst) {
            this.recordGuardedInput(data);
            return;
          }
          this.clearRefusedBurst();
          this.send(data);
        } else if (!this.holdsInput()) {
          if (!this.hasBeenReady && this.canConnect()) {
            // Pane is still starting for the first time; drop silently as before (#3489).
            this.droppedInput.dropped(data);
          } else {
            this.recordRefusedInput(data);
          }
        } else if (!this.canConnect()) {
          if (this.held.length > 0 || this.refusing) this.interrupt();
          this.recordRefusedInput(data);
        } else if (this.refusing || inRefusedBurst) {
          this.recordRefusedInput(data);
        } else {
          this.clearRefusedBurst();
          this.hold(data);
        }
      },
      // Nothing reaches a session that is not ready; it gets the latest size once it is.
      resize: (cols, rows) => {
        if (this.status === 'ready' && this.canConnect()) {
          this.pendingSize = null;
          this.connector.resize?.(cols, rows);
        } else {
          this.pendingSize = { cols, rows };
        }
      },
      dropped: (data) => {
        if (!data) return;
        if (!this.hasBeenReady && !this.holdsInput() && this.canConnect()) {
          this.droppedInput.dropped(data);
          return;
        }
        if (this.holdsInput() && (this.held.length > 0 || this.refusing)) this.interrupt();
        this.recordRefusedInput(data);
      },
    });
    runInAction(() => {
      this.pty = pty;
    });
    return pty;
  }

  private send(data: string): void {
    this.droppedInput.flush();
    this.guardedInput.flush();
    this.connector.sendInput?.(data);
  }

  private hold(data: string): void {
    const now = this.now();
    if (!this.refusing && this.isHeldTooOld()) {
      this.refuse('age', now);
      this.recordRefusedInput(data, 'age');
      return;
    }
    if (!this.refusing && this.heldChars + data.length > HELD_INPUT_MAX_CHARS) {
      this.refuse('size', now);
      this.recordRefusedInput(data, 'size');
      return;
    }
    if (this.refusing) {
      this.recordRefusedInput(data);
      return;
    }
    this.heldSince ??= now;
    this.heldLastAt = now;
    this.held.push(data);
    this.heldChars += data.length;
  }

  /** The session is ready: send what was held as one write, unless it is too old. */
  private releaseHeld(): void {
    const wasRefusing = this.refusing;
    this.refusing = false;
    if (this.isHeldTooOld()) {
      const lastHeldAt = this.heldLastAt;
      this.discardHeld();
      if (!wasRefusing) {
        this.refusedBurstLastAt = lastHeldAt ?? this.now();
        if (!this.refusedBurstWarned) {
          this.refusedBurstWarned = true;
          this.options.onInputRefused?.('age');
        }
      }
    } else if (this.held.length > 0) {
      const data = this.held.join('');
      this.resetHeld();
      this.send(data);
    }
  }

  private holdsInput(): boolean {
    return this.status === 'connecting' && this.options.holdInputWhileConnecting === true;
  }

  /** Keys were lost during the hold: drop what is held and refuse the rest until ready. */
  private interrupt(): void {
    // Already refusing after a size cap: no second warning, but what is held must not go either.
    if (this.refusing) {
      this.discardHeld();
    } else {
      this.refuse('gap');
    }
  }

  private refuse(reason: HeldInputRefusal, burstAt?: number): void {
    const now = this.now();
    if (!this.refusing && !this.isInRefusedBurst(now)) {
      this.refusedBurstWarned = false;
    }
    const lastHeldAt = this.heldLastAt;
    this.refusing = true;
    if (reason !== 'size') this.discardHeld();
    this.advanceRefusedBurst(burstAt ?? lastHeldAt ?? now);
    if (!this.refusedBurstWarned) {
      this.refusedBurstWarned = true;
      this.options.onInputRefused?.(reason);
    }
  }

  private recordGuardedInput(data: string): void {
    const now = this.now();
    this.guardedInput.dropped(data);
    this.advanceRefusedBurst(now);
    if (!this.refusedBurstWarned) {
      this.refusedBurstWarned = true;
      this.options.onInputRefused?.('unavailable');
    }
  }

  private recordRefusedInput(data: string, reason: HeldInputRefusal = 'unavailable'): void {
    const now = this.now();
    if (!this.refusing && !this.isInRefusedBurst(now)) {
      this.refusedBurstWarned = false;
    }
    this.droppedInput.dropped(data);
    this.advanceRefusedBurst(now);
    if (!this.refusedBurstWarned) {
      this.refusedBurstWarned = true;
      this.options.onInputRefused?.(reason);
    }
  }

  private advanceRefusedBurst(at: number): void {
    this.refusedBurstLastAt =
      this.refusedBurstLastAt !== undefined ? Math.max(this.refusedBurstLastAt, at) : at;
  }

  private isInRefusedBurst(now: number): boolean {
    return (
      this.refusedBurstLastAt !== undefined &&
      now - this.refusedBurstLastAt < REFUSED_BURST_PAUSE_MS
    );
  }

  private clearRefusedBurst(): void {
    this.refusedBurstLastAt = undefined;
    this.refusedBurstWarned = false;
  }

  private isHeldTooOld(): boolean {
    return this.heldSince !== undefined && this.now() - this.heldSince > HELD_INPUT_MAX_AGE_MS;
  }

  /** Counts held input as dropped, in the same per-outage summary, and forgets it. */
  private discardHeld(): void {
    for (const chunk of this.held) this.droppedInput.dropped(chunk);
    this.resetHeld();
  }

  private resetHeld(): void {
    this.held = [];
    this.heldChars = 0;
    this.heldSince = undefined;
    this.heldLastAt = undefined;
  }

  private now(): number {
    return this.options.now?.() ?? performance.now();
  }

  private flushInputLogs(): void {
    this.droppedInput.flush();
    this.guardedInput.flush();
    this.connector.flushInput?.();
  }

  dispose() {
    this.hasBeenReady = false;
    this.discardHeldInput();
    this.clearRefusedBurst();
    this.pendingSize = null;
    this.flushInputLogs();
    this.version++;
    this.lifetime++;
    this.connectPromise = null;
    this.pty?.dispose();
    runInAction(() => {
      this.pty = null;
      this.status = 'disconnected';
    });
  }

  destroy() {
    this.connectionRequested = false;
    this.dispose();
  }
}

function noopConnector(): FrontendPtyConnector {
  return {
    connect() {
      return () => {};
    },
  };
}
