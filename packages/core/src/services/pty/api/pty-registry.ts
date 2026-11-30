import type { LiveLogSource } from '@emdash/wire/live';
import { PtySession, type PtySessionOptions } from './pty-session';
import type { PtyProcess, PtySpawnSpec, PtySpawner } from './types';

export interface PtyRegistryOptions {
  onSessionChanged?: (key: string, session: PtySession | null) => void;
}

/**
 * Why a pending create was cancelled, recorded where the cancellation happens: a newer create
 * for the key superseded it (`replaced`), or the key/registry was disposed (`disposed`). The
 * first cause wins — a later dispose does not rewrite an earlier replacement.
 */
export type PtyCreateCancellationReason = 'replaced' | 'disposed';

/** A create superseded by a newer create for its key, or disposed, while it was spawning. */
export class PtyCreateCancelledError extends Error {
  constructor(
    readonly key: string,
    readonly reason: PtyCreateCancellationReason = 'disposed'
  ) {
    super(`PTY session '${key}' was replaced or disposed while it was starting`);
    this.name = 'PtyCreateCancelledError';
  }
}

export class PtyRegistry {
  private readonly sessions = new Map<string, PtySession>();
  /** Key -> claim of the newest create still spawning for it. */
  private readonly claims = new Map<string, number>();
  /** Claim -> why it was cancelled, recorded at cancellation time; dropped when it settles. */
  private readonly cancellations = new Map<number, PtyCreateCancellationReason>();
  private lastClaim = 0;

  constructor(
    private readonly spawner: PtySpawner,
    private readonly options: PtyRegistryOptions = {}
  ) {}

  async create(
    key: string,
    spec: PtySpawnSpec,
    options: PtySessionOptions & { replaceExisting?: boolean } = {}
  ): Promise<PtySession> {
    if (options.replaceExisting ?? true) {
      // Disposes the registered session and cancels any create still spawning for the key,
      // recorded as a replacement (this create is the newer one taking over).
      this.dispose(key, 'replaced');
    } else if (this.sessions.has(key) || this.claims.has(key)) {
      throw new Error(`PTY session '${key}' already exists`);
    }

    // The newest claim for a key wins, whatever order the spawns resolve in.
    const claim = ++this.lastClaim;
    this.claims.set(key, claim);
    let proc: PtyProcess;
    try {
      proc = await this.spawner.spawn(spec);
    } catch (error) {
      if (this.claims.get(key) === claim) this.claims.delete(key);
      this.cancellations.delete(claim);
      throw error;
    }
    if (this.claims.get(key) !== claim) {
      // Superseded by a newer create, or disposed while spawning: the process never
      // becomes a session and never touches the key's entry.
      const reason =
        this.cancellations.get(claim) ?? (this.claims.has(key) ? 'replaced' : 'disposed');
      this.cancellations.delete(claim);
      proc.kill();
      throw new PtyCreateCancelledError(key, reason);
    }
    this.claims.delete(key);
    this.cancellations.delete(claim);
    options.onProcess?.(proc);
    // Callbacks act only while their session is the registered one: a callback may itself
    // dispose the key (for example from `onExit`), and nothing must then report the disposed
    // session as changed.
    const registered = () => this.sessions.get(key) === session;
    const session: PtySession = new PtySession(key, spec, proc, {
      ...options,
      onExit: (info) => {
        if (!registered()) return;
        options.onExit?.(info);
        if (registered()) this.options.onSessionChanged?.(key, session);
      },
      onStateChange: () => {
        if (!registered()) return;
        options.onStateChange?.();
        if (registered()) this.options.onSessionChanged?.(key, session);
      },
    });
    this.sessions.set(key, session);
    this.options.onSessionChanged?.(key, session);
    return session;
  }

  get(key: string): PtySession | undefined {
    return this.sessions.get(key);
  }

  getLog(key: string): LiveLogSource | null {
    return this.sessions.get(key)?.output ?? null;
  }

  write(key: string, data: string): boolean {
    const session = this.sessions.get(key);
    if (!session) return false;
    session.write(data);
    return true;
  }

  resize(key: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(key);
    if (!session) return false;
    session.resize(cols, rows);
    return true;
  }

  kill(key: string): boolean {
    const session = this.sessions.get(key);
    if (!session) return false;
    session.kill();
    return true;
  }

  /** Disposes `key`'s session and cancels a create for it that is still spawning. */
  dispose(key: string, reason: PtyCreateCancellationReason = 'disposed'): boolean {
    this.cancelClaim(key, reason);
    const session = this.sessions.get(key);
    if (!session) return false;
    session.dispose();
    this.sessions.delete(key);
    this.options.onSessionChanged?.(key, null);
    return true;
  }

  killAll(): void {
    for (const key of [...this.claims.keys()]) {
      this.cancelClaim(key, 'disposed');
    }
    for (const key of [...this.sessions.keys()]) {
      this.dispose(key);
    }
  }

  /** Cancels the pending claim for `key`, if any. The first cancellation cause wins. */
  private cancelClaim(key: string, reason: PtyCreateCancellationReason): void {
    const claim = this.claims.get(key);
    if (claim === undefined) return;
    this.claims.delete(key);
    if (!this.cancellations.has(claim)) this.cancellations.set(claim, reason);
  }
}
