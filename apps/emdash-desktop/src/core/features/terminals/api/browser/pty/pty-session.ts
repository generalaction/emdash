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

/** Why held type-ahead was refused: too much, too old, or keys were lost in the middle of it. */
export type HeldInputRefusal = 'size' | 'age' | 'gap';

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
  /** Called once per start or re-attach when a cap makes the session refuse input. */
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
  /** Input typed while the session cannot send (Host unavailable, re-attaching), per episode. */
  private readonly droppedInput: DroppedInputLog;
  /** Type-ahead held while connecting (in memory only; never logged). */
  private held: string[] = [];
  private heldChars = 0;
  private heldSince: number | undefined;
  /** A cap was hit or keys were lost: refuse input until ready, so a replay never has a gap. */
  private refusing = false;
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
      { sessionId }
    );
    makeAutoObservable<
      this,
      'droppedInput' | 'held' | 'heldChars' | 'heldSince' | 'refusing' | 'pendingSize' | 'options'
    >(this, {
      pty: false,
      droppedInput: false,
      held: false,
      heldChars: false,
      heldSince: false,
      refusing: false,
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
          this.discardHeldInput();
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
        if (this.status === 'ready' && this.canConnect()) {
          this.send(data);
        } else if (!this.holdsInput() || isTerminalGeneratedInput(data)) {
          this.droppedInput.dropped(data);
        } else if (!this.canConnect()) {
          this.droppedInput.dropped(data);
          this.interrupt();
        } else {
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
        this.droppedInput.dropped(data);
        if (this.holdsInput()) this.interrupt();
      },
    });
    runInAction(() => {
      this.pty = pty;
    });
    return pty;
  }

  private send(data: string): void {
    const send = this.connector.sendInput?.(data);
    if (send) void this.droppedInput.track(data, send);
    else this.droppedInput.flush();
  }

  private hold(data: string): void {
    if (!this.refusing && this.isHeldTooOld()) this.refuse('age');
    if (!this.refusing && this.heldChars + data.length > HELD_INPUT_MAX_CHARS) this.refuse('size');
    if (this.refusing) {
      this.droppedInput.dropped(data);
      return;
    }
    this.heldSince ??= this.now();
    this.held.push(data);
    this.heldChars += data.length;
  }

  /** The session is ready: send what was held as one write, unless it is too old. */
  private releaseHeld(): void {
    const wasRefusing = this.refusing;
    this.refusing = false;
    if (this.isHeldTooOld()) {
      this.discardHeld();
      if (!wasRefusing) this.options.onInputRefused?.('age');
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
    // Already refusing (a cap was hit): no second warning, but what is held still goes.
    if (this.refusing) this.discardHeld();
    else this.refuse('gap');
  }

  private refuse(reason: HeldInputRefusal): void {
    this.refusing = true;
    // Too old, or a gap: what is held is not replayed either.
    if (reason !== 'size') this.discardHeld();
    this.options.onInputRefused?.(reason);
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
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private flushInputLogs(): void {
    this.droppedInput.flush();
    this.connector.flushInput?.();
  }

  dispose() {
    this.discardHeldInput();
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
