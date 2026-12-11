import { randomUUID } from 'node:crypto';
import { err, ok, type PendingLease, type Result } from '@emdash/shared';
import {
  createAsyncCache,
  createResourceCache,
  type AsyncCache,
  type ResourceCache,
  type Scope,
} from '@emdash/shared/concurrency';
import { isOneOf, trimEndWhile } from '@emdash/shared/util';
import type { LiveLogSource } from '@emdash/wire/live';
import type { AgentConfigAuthError, AuthStatusModelState } from '#runtimes/agent-config/api';
import {
  agentEnvFingerprint,
  type AgentAuthStatus,
  type AgentEnv,
  type AgentHostError,
} from '#services/agent-plugins/api/plugins';
import {
  PtyRegistry,
  resolveLocalPtySpawn,
  type PtyExitInfo,
  type PtySession,
} from '#services/pty/api';
import type { AgentInstallManager } from './install';
import type { AgentConfigRuntimeDeps } from './types';

const CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;
// SGR and charset designations can style just part of a URL without breaking it.
const INLINE_STYLE_ESCAPES = /(?:\x1b\[|\x9b)[0-?]*m|\x1b[ -/]+[0-~]/g;
const URL_PATTERN = /https?:\/\/[^\s"'<>\x00-\x1f\x7f-\x9f]+/i;

export type LoginDimensions = {
  cols: number;
  rows: number;
};

type LoginKey = {
  providerId: string;
  methodId: string;
  generation: string;
  dimensions?: LoginDimensions;
  env?: AgentEnv;
};

/**
 * Auth status is per provider and effective env: two envs may be two accounts. The key holds the
 * env's fingerprint only; the env itself is kept just while its probe is pending.
 */
type StatusKey = { providerId: string; epoch: number; fingerprint: string };

type LoginSession = {
  providerId: string;
  generation: string;
  pty: PtySession;
  seenUrls: Set<string>;
};

type LoginLease = {
  generation: string;
  key: LoginKey;
  lease: PendingLease<LoginSession>;
};

export class AgentAuthManager {
  private readonly scope: Scope;
  private readonly statusCache: AsyncCache<StatusKey, AgentAuthStatus>;
  private readonly statusGenerations = new Map<string, number>();
  /** A probe cannot be reused across invalidation or the start of another login. */
  private readonly statusEpochs = new Map<string, number>();
  /** Per provider, the status cache entries this manager created and how many reads await each. */
  private readonly statusEntries = new Map<
    string,
    Map<string, { key: StatusKey; pending: number }>
  >();
  /** Env of each status entry whose probe may still be loading, by entry id. */
  private readonly probeEnvs = new Map<string, AgentEnv | undefined>();
  private readonly publishedEnvs = new Map<string, string>();
  private readonly ptys: PtyRegistry;
  private readonly loginSource: ResourceCache<LoginKey, LoginSession>;
  private readonly loginLeases = new Map<string, LoginLease>();

  constructor(
    private readonly deps: AgentConfigRuntimeDeps,
    private readonly install: AgentInstallManager
  ) {
    this.scope = deps.scope.child('auth');
    this.ptys = new PtyRegistry(deps.ptySpawner);
    this.loginSource = createResourceCache<LoginKey, LoginSession>({
      key: loginKeyId,
      scope: this.scope,
      label: 'login-source',
      create: (key, scope) => this.createLoginSession(key, scope),
      onError: (error, keyId) => {
        deps.logger.warn('AgentAuthManager: login PTY creation failed', {
          key: keyId,
          error: errorMessage(error),
        });
      },
    });
    this.statusCache = createAsyncCache({
      key: statusKeyId,
      scope: this.scope,
      label: 'auth-status',
      ttlMs: CACHE_TTL_MS,
      load: (key) => this.probe(key.providerId, this.probeEnvs.get(statusKeyId(key))),
      onError: (error, keyId) => {
        deps.logger.warn('AgentAuthManager: status probe failed', {
          providerId: keyId.split('\0')[0],
          error: errorMessage(error),
        });
      },
    });
    this.scope.add(() => {
      this.loginLeases.clear();
      this.statusGenerations.clear();
      this.publishedEnvs.clear();
      this.statusEpochs.clear();
      this.statusEntries.clear();
      this.probeEnvs.clear();
    });
  }

  async getStatus(
    providerId: string,
    options: { refresh?: boolean; env?: AgentEnv } = {}
  ): Promise<AgentAuthStatus> {
    // Taken before joining any in-flight probe, so only the newest request publishes.
    const generation = this.enterEnv(providerId, options.env);
    const key = this.trackStatusRead(providerId, options.env);
    try {
      const status = await (options.refresh
        ? this.statusCache.refresh(key)
        : this.statusCache.get(key));
      if (!this.scope.disposed && this.statusGenerations.get(providerId) === generation) {
        this.publishStatus(providerId, status);
      }
      return status;
    } finally {
      this.untrackStatusRead(key);
    }
  }

  /** Forget the provider's status without probing: the next reader probes under its own env. */
  invalidateStatus(providerId: string): void {
    this.statusEpochs.set(providerId, (this.statusEpochs.get(providerId) ?? 0) + 1);
    this.nextStatusGeneration(providerId);
    this.publishedEnvs.delete(providerId);
    this.publishStatus(providerId, { kind: 'unknown' });
    this.pruneStatusEntries(providerId);
  }

  markUnauthenticated(providerId: string, message?: string): AgentAuthStatus {
    const status: AgentAuthStatus = { kind: 'unauthenticated', message };
    this.nextStatusGeneration(providerId);
    this.statusCache.set(this.statusEntry(providerId, 'none').key, status);
    this.publishStatus(providerId, status);
    return status;
  }

  async refreshAuthStatus(
    providerId: string,
    env?: AgentEnv
  ): Promise<Result<AgentAuthStatus, AgentConfigAuthError>> {
    if (!this.hasProvider(providerId)) return err({ type: 'unknown-provider', providerId });
    return ok(await this.getStatus(providerId, { refresh: true, env }));
  }

  async startLogin(
    providerId: string,
    methodId: string,
    dimensions?: LoginDimensions,
    env?: AgentEnv
  ): Promise<Result<void, AgentConfigAuthError>> {
    if (!this.hasProvider(providerId)) return err({ type: 'unknown-provider', providerId });
    await this.releaseLogin(providerId, undefined, { force: true });
    const generation = randomUUID();
    const key = { providerId, methodId, generation, dimensions, env };
    const lease = this.loginSource.acquire(key);
    this.loginLeases.set(providerId, { generation, key, lease });
    try {
      await lease.ready();
      if (!this.isCurrentLogin(providerId, generation)) {
        return err({ type: 'invalid-state', message: 'Login was superseded while starting' });
      }
      return ok();
    } catch (error) {
      if (this.isCurrentLogin(providerId, generation)) this.loginLeases.delete(providerId);
      await lease.release();
      return err({ type: 'invalid-state', message: errorMessage(error) });
    }
  }

  async cancelLogin(providerId: string): Promise<Result<void, AgentConfigAuthError>> {
    if (!this.hasProvider(providerId)) return err({ type: 'unknown-provider', providerId });
    await this.releaseLogin(providerId, undefined, { force: true });
    this.publish(providerId, (current) => ({ ...current, login: null }));
    return ok();
  }

  sendLoginInput(providerId: string, data: string): Result<void, AgentConfigAuthError> {
    if (!this.hasProvider(providerId)) return err({ type: 'unknown-provider', providerId });
    const session = this.currentLogin(providerId);
    if (!session) return noLogin(providerId);
    session.pty.write(data);
    return ok();
  }

  resizeLogin(providerId: string, cols: number, rows: number): Result<void, AgentConfigAuthError> {
    if (!this.hasProvider(providerId)) return err({ type: 'unknown-provider', providerId });
    const session = this.currentLogin(providerId);
    if (!session) return noLogin(providerId);
    session.pty.resize(cols, rows);
    return ok();
  }

  markUrlHandled(providerId: string, urlId: string): Result<void, AgentConfigAuthError> {
    if (!this.hasProvider(providerId)) return err({ type: 'unknown-provider', providerId });
    this.publish(providerId, (current) => {
      if (current.login?.pendingUrl?.id !== urlId) return current;
      return {
        ...current,
        login: {
          ...current.login,
          pendingUrl: null,
        },
      };
    });
    return ok();
  }

  loginOutput(providerId: string): LiveLogSource | null {
    return this.currentLogin(providerId)?.pty.output ?? null;
  }

  dispose(): Promise<void> {
    return this.scope.dispose();
  }

  private async createLoginSession(key: LoginKey, scope: Scope): Promise<LoginSession> {
    const { providerId, methodId, generation, dimensions } = key;
    const loginCommand = await this.deps.agentHost.buildLoginCommand(providerId, methodId, key.env);
    if (!loginCommand.success) throw new Error(agentConfigAuthErrorMessage(loginCommand.error));
    const { command, args, env } = loginCommand.data;
    if (!this.isCurrentLogin(providerId, generation)) {
      throw new Error('Login was superseded while resolving the login command');
    }
    const startedAt = Date.now();
    const seenUrls = new Set<string>();
    // Keep a same-env status, but never let a previous login's probe finish this login.
    this.statusEpochs.set(providerId, (this.statusEpochs.get(providerId) ?? 0) + 1);
    this.enterEnv(providerId, key.env);
    this.publish(providerId, (current) => ({
      ...current,
      login: {
        methodId,
        startedAt,
        pendingUrl: null,
        exit: null,
      },
    }));

    const spawn = resolveLocalPtySpawn({
      intent: {
        kind: 'run-command',
        cwd: this.deps.agentHost.homeDir,
        command: { kind: 'argv', command, args },
      },
      platform: this.deps.platform ?? process.platform,
      env,
    });

    const pty = await this.ptys.create(
      providerId,
      {
        invocation: spawn.invocation,
        cwd: this.deps.agentHost.homeDir,
        env: spawn.env,
        cols: dimensions?.cols ?? DEFAULT_COLS,
        rows: dimensions?.rows ?? DEFAULT_ROWS,
      },
      {
        replaceExisting: false,
        onData: (chunk) => this.detectUrl(providerId, generation, seenUrls, chunk),
        onExit: (info) => {
          void this.handleLoginExit(providerId, generation, info, key.env);
        },
      }
    );
    scope.add(() => {
      if (this.ptys.get(providerId) === pty) this.ptys.dispose(providerId);
    });
    return { providerId, generation, pty, seenUrls };
  }

  private async handleLoginExit(
    providerId: string,
    generation: string,
    info: PtyExitInfo,
    env: AgentEnv | undefined
  ): Promise<void> {
    if (!this.isCurrentLogin(providerId, generation)) return;
    const epoch = this.statusEpochs.get(providerId);
    this.publishLoginExit(providerId, generation, info);
    await this.releaseLogin(providerId, generation);
    if (this.scope.disposed || this.statusEpochs.get(providerId) !== epoch) return;
    await this.getStatus(providerId, { refresh: true, env }).catch((error) => {
      this.deps.logger.warn('AgentAuthManager: failed to refresh auth after login exit', {
        providerId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async releaseLogin(
    providerId: string,
    generation?: string,
    options: { force?: boolean } = {}
  ): Promise<void> {
    const entry = this.loginLeases.get(providerId);
    if (entry) {
      if (generation && entry.generation !== generation) return;
      this.loginLeases.delete(providerId);
      if (options.force) await this.loginSource.invalidate(entry.key);
      await entry.lease.release();
      return;
    }
  }

  private statusEntry(providerId: string, fingerprint: string) {
    const epoch = this.statusEpochs.get(providerId) ?? 0;
    const key: StatusKey = { providerId, epoch, fingerprint };
    const entries = this.statusEntries.get(providerId) ?? new Map();
    this.statusEntries.set(providerId, entries);
    const entry = entries.get(statusKeyId(key)) ?? { key, pending: 0 };
    entries.set(statusKeyId(key), entry);
    return entry;
  }

  private trackStatusRead(providerId: string, env: AgentEnv | undefined): StatusKey {
    const entry = this.statusEntry(providerId, agentEnvFingerprint(env));
    entry.pending += 1;
    this.probeEnvs.set(statusKeyId(entry.key), env);
    return entry.key;
  }

  private untrackStatusRead(key: StatusKey): void {
    const entry = this.statusEntries.get(key.providerId)?.get(statusKeyId(key));
    if (entry && --entry.pending === 0) this.probeEnvs.delete(statusKeyId(key));
    this.pruneStatusEntries(key.providerId);
  }

  /**
   * Drops the provider's cache entries other than the newest request's, so a status (and the env
   * it was probed under) for an earlier env does not stay in memory. Entries still being read are
   * kept until their reads settle.
   */
  private pruneStatusEntries(providerId: string): void {
    const epoch = this.statusEpochs.get(providerId) ?? 0;
    const current = this.publishedEnvs.get(providerId);
    const entries = this.statusEntries.get(providerId);
    for (const [id, { key, pending }] of entries ?? []) {
      if (pending > 0 || (key.epoch === epoch && key.fingerprint === current)) continue;
      if (!this.scope.disposed) this.statusCache.invalidate(key);
      entries?.delete(id);
    }
  }

  /** Starts a status generation for `env`; another env's status is cleared, not kept showing. */
  private enterEnv(providerId: string, env: AgentEnv | undefined): number {
    const fingerprint = agentEnvFingerprint(env);
    const previous = this.publishedEnvs.get(providerId);
    this.publishedEnvs.set(providerId, fingerprint);
    if (previous !== undefined && previous !== fingerprint) {
      this.publishStatus(providerId, { kind: 'unknown' });
    }
    return this.nextStatusGeneration(providerId);
  }

  private async probe(providerId: string, env: AgentEnv | undefined): Promise<AgentAuthStatus> {
    try {
      const status = await this.deps.agentHost.checkAuthStatus(providerId, env);
      if (!status.success) {
        this.deps.logger.warn('AgentAuthManager: spawn context resolution failed', {
          providerId,
          error: agentConfigAuthErrorMessage(status.error),
        });
        return { kind: 'unknown' };
      }
      return status.data;
    } catch (error) {
      this.deps.logger.warn('AgentAuthManager: status probe failed', {
        providerId,
        error: errorMessage(error),
      });
      return { kind: 'unknown' };
    }
  }

  private detectUrl(
    providerId: string,
    generation: string,
    seenUrls: Set<string>,
    chunk: string
  ): void {
    if (!this.isCurrentLogin(providerId, generation)) return;
    const url = extractAuthUrl(chunk);
    if (!url) return;
    if (seenUrls.has(url)) return;
    seenUrls.add(url);

    this.publish(providerId, (current) => {
      if (!current.login || current.login.pendingUrl) return current;
      return {
        ...current,
        login: {
          ...current.login,
          pendingUrl: { id: randomUUID(), url },
        },
      };
    });
  }

  private publishLoginExit(providerId: string, generation: string, exit: PtyExitInfo): void {
    if (!this.isCurrentLogin(providerId, generation)) return;
    this.publish(providerId, (current) => {
      if (!current.login) return current;
      return {
        ...current,
        login: {
          ...current.login,
          exit,
        },
      };
    });
  }

  private publishStatus(providerId: string, status: AgentAuthStatus): void {
    this.publish(providerId, (current) => {
      // Reconfirming cached credentials is not the end of a running re-login.
      const reauthRunning =
        current.status.kind === 'authenticated' && this.loginLeases.has(providerId);
      return {
        status,
        login: status.kind === 'authenticated' && !reauthRunning ? null : current.login,
      };
    });
  }

  private publish(
    providerId: string,
    update: (current: AuthStatusModelState) => AuthStatusModelState
  ): void {
    if (this.scope.disposed) return;
    const current = this.install.getAuth(providerId);
    this.install.updateAuth(providerId, update(current));
  }

  private hasProvider(providerId: string): boolean {
    return this.deps.agentHost.get(providerId) !== undefined;
  }

  private currentLogin(providerId: string): LoginSession | null {
    const active = this.loginLeases.get(providerId);
    const session = active ? this.loginSource.peek(active.key) : undefined;
    if (!session || !this.isCurrentLogin(providerId, session.generation)) return null;
    return session;
  }

  private isCurrentLogin(providerId: string, generation: string): boolean {
    return this.loginLeases.get(providerId)?.generation === generation;
  }

  private nextStatusGeneration(providerId: string): number {
    const next = (this.statusGenerations.get(providerId) ?? 0) + 1;
    this.statusGenerations.set(providerId, next);
    return next;
  }
}

// trimEndWhile, not /[),.;\]]+$/u: the end-anchored regex is quadratic on a long run in
// provider output, and the workspace server runs this on Node.
const isTrailingUrlPunctuation = isOneOf('),.;]');

export function stripTrailingUrlPunctuation(url: string): string {
  return trimEndWhile(url, isTrailingUrlPunctuation);
}

export function extractAuthUrl(chunk: string): string | null {
  // Keep OSC 8 targets: the first match ends at BEL or ST, before the (possibly wrapped) label.
  const match = URL_PATTERN.exec(chunk.replace(INLINE_STYLE_ESCAPES, ''));
  return match ? stripTrailingUrlPunctuation(match[0]) : null;
}

function statusKeyId({ providerId, epoch, fingerprint }: StatusKey): string {
  return `${providerId}\0${epoch}\0${fingerprint}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function loginKeyId(key: LoginKey): string {
  return `${key.providerId}:${key.methodId}:${key.generation}`;
}

function agentConfigAuthErrorMessage(error: AgentConfigAuthError | AgentHostError): string {
  return 'message' in error ? error.message : error.type;
}

function noLogin(providerId: string): Result<void, AgentConfigAuthError> {
  return err({
    type: 'invalid-state',
    message: `No login PTY is active for provider '${providerId}'`,
  });
}
