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
  private readonly claims = new Map<string, { cancelled?: PtyCreateCancellationReason }>();

  constructor(
    private readonly spawner: PtySpawner,
    private readonly options: PtyRegistryOptions = {}
  ) {}

  async create(
    key: string,
    spec: PtySpawnSpec,
    options: PtySessionOptions & { replaceExisting?: boolean } = {}
  ): Promise<PtySession> {
    const replaceExisting = options.replaceExisting ?? true;
    if (replaceExisting) {
      this.cancelClaim(key, 'replaced');
    } else if (this.sessions.has(key) || this.claims.has(key)) {
      throw new Error(`PTY session '${key}' already exists`);
    }

    // The newest claim for a key wins, whatever order the spawns resolve in.
    const claim: { cancelled?: PtyCreateCancellationReason } = {};
    this.claims.set(key, claim);
    let proc: PtyProcess;
    try {
      if (replaceExisting) this.disposeSession(key);
      if (claim.cancelled) throw new PtyCreateCancelledError(key, claim.cancelled);
      proc = await this.spawner.spawn(spec);
    } catch (error) {
      if (claim.cancelled) throw new PtyCreateCancelledError(key, claim.cancelled);
      this.claims.delete(key);
      throw error;
    }
    if (claim.cancelled) {
      // Superseded by a newer create, or disposed while spawning: the process never
      // becomes a session and never touches the key's entry.
      proc.kill();
      throw new PtyCreateCancelledError(key, claim.cancelled);
    }
    this.claims.delete(key);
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
  dispose(key: string): boolean {
    this.cancelClaim(key, 'disposed');
    return this.disposeSession(key);
  }

  private disposeSession(key: string): boolean {
    const session = this.sessions.get(key);
    if (!session) return false;
    session.dispose();
    this.sessions.delete(key);
    this.options.onSessionChanged?.(key, null);
    return true;
  }

  killAll(): void {
    for (const claim of this.claims.values()) claim.cancelled = 'disposed';
    this.claims.clear();
    for (const key of [...this.sessions.keys()]) {
      this.dispose(key);
    }
  }

  /** Cancels the pending claim for `key`, if any. The first cancellation cause wins. */
  private cancelClaim(key: string, reason: PtyCreateCancellationReason): void {
    const claim = this.claims.get(key);
    if (claim === undefined) return;
    claim.cancelled = reason;
    this.claims.delete(key);
  }
}
