import { stat } from 'node:fs/promises';
import type { Scope } from '@emdash/shared/concurrency';
import {
  comparisonKeyForAbsolutePath,
  formatAbsolute,
  parseNativeAbsolute,
  type HostAbsolutePath,
} from '#primitives/path/api';
import type { SessionKiller, WorkspaceSessionClients } from './session-cleanup';

export interface WorkspaceSessionGcOptions {
  clients: WorkspaceSessionClients;
  killSessions: SessionKiller;
  intervalMs: number;
  scope?: Scope;
  onError?: (error: unknown) => void;
}

/**
 * Background sweep for sessions whose workspace path vanished outside a registry
 * verb (an `rm -rf` behind the host's back): kills every ACP, TUI, and terminal
 * session under a definitively missing path. Deliberate teardown flows through
 * deactivateWorkspace.
 */
export class WorkspaceSessionGc {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(private readonly options: WorkspaceSessionGcOptions) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.poke();
    }, this.options.intervalMs);
    this.timer.unref?.();
    this.options.scope?.add(() => this.dispose());
  }

  poke(): void {
    if (this.running) return;
    this.running = this.runOnce()
      .catch((error) => this.options.onError?.(error))
      .finally(() => {
        this.running = undefined;
      });
  }

  async runOnce(): Promise<void> {
    const paths = await this.missingSessionPaths();
    for (const path of paths) {
      try {
        await this.options.killSessions(formatAbsolute(path));
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }

  dispose(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async missingSessionPaths(): Promise<HostAbsolutePath[]> {
    const candidates = await this.sessionPaths();
    const missing: HostAbsolutePath[] = [];
    for (const path of candidates) {
      if (await isDefinitivelyMissing(path)) {
        missing.push(path);
      }
    }
    return missing;
  }

  private async sessionPaths(): Promise<HostAbsolutePath[]> {
    const [terminalSnapshot, acpSnapshot, tuiSnapshot] = await Promise.all([
      this.options.clients.terminals.sessions.state(undefined, 'list').snapshot(),
      this.options.clients.acp.sessions.state(undefined, 'list').snapshot(),
      this.options.clients.tuiAgents.sessions.state(undefined, 'list').snapshot(),
    ]);

    const byPath = new Map<string, HostAbsolutePath>();
    const add = (path: HostAbsolutePath | null) => {
      if (!path) return;
      byPath.set(comparisonKeyForAbsolutePath(path), path);
    };

    for (const session of Object.values(terminalSnapshot.data)) {
      add(session.key.workspace.path);
    }
    for (const session of Object.values(acpSnapshot.data)) {
      add(session.cwd ? parsePath(session.cwd) : null);
    }
    for (const session of Object.values(tuiSnapshot.data)) {
      add(session.cwd ? parsePath(session.cwd) : null);
    }
    return [...byPath.values()];
  }
}

function parsePath(value: string): HostAbsolutePath | null {
  const parsed = parseNativeAbsolute(value);
  return parsed.success ? parsed.data : null;
}

async function isDefinitivelyMissing(path: HostAbsolutePath): Promise<boolean> {
  try {
    await stat(formatAbsolute(path));
    return false;
  } catch (error) {
    return isMissingFsError(error);
  }
}

function isMissingFsError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    String((error as { code?: unknown }).code) === 'ENOENT'
  );
}
