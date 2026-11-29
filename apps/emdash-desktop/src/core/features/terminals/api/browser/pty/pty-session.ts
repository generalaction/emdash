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

export type HeldInputRefusal = 'size' | 'age';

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
  /** A cap was hit: refuse input until the session is ready, so a replay never has a gap. */
  private refusing = false;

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
      'droppedInput' | 'held' | 'heldChars' | 'heldSince' | 'refusing' | 'options'
    >(this, {
      pty: false,
      droppedInput: false,
      held: false,
      heldChars: false,
      heldSince: false,
      refusing: false,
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
    if (this.connectionRequested && this.status === 'disconnected') {
      // Failure remains observable and can be retried by the next Host wake or user action.
      void this.connect().catch(() => {});
    }
  }

  /** Request fresh reconciliation, including when an older attachment is still in flight. */
  async refreshAttachment(): Promise<void> {
    if (!this.connectionRequested || !this.canConnect()) return;
    this.version++;
    return this.reconcile();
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
              runInAction(() => {
                this.status = 'ready';
              });
              this.releaseHeld();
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
        } else if (
          this.status === 'connecting' &&
          this.canConnect() &&
          this.options.holdInputWhileConnecting
        ) {
          this.hold(data);
        } else {
          this.droppedInput.dropped(data);
        }
      },
      resize: (cols, rows) => {
        if (this.canConnect()) this.connector.resize?.(cols, rows);
      },
      dropped: (data) => this.droppedInput.dropped(data),
    });
    runInAction(() => {
      this.pty = pty;
    });
    return pty;
  }

  private send(data: string): void {
    this.droppedInput.flush();
    this.connector.sendInput?.(data);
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
    if (this.isHeldTooOld()) {
      this.discardHeld();
      if (!this.refusing) this.options.onInputRefused?.('age');
    } else if (this.held.length > 0) {
      const data = this.held.join('');
      this.resetHeld();
      this.send(data);
    }
    this.refusing = false;
  }

  private refuse(reason: HeldInputRefusal): void {
    this.refusing = true;
    // Too old: what is held is not replayed either.
    if (reason === 'age') this.discardHeld();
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

  dispose() {
    this.discardHeldInput();
    this.droppedInput.flush();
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
