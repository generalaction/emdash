import type { HostRef } from '@emdash/core/primitives/host/api';
import {
  normalizeRepositoryHost,
  parseRepositoryRef,
} from '@emdash/core/primitives/repository/api';
import { integrationPluginRegistry } from '@emdash/plugins/integrations';
import type { PullRequestAuthError } from '@emdash/plugins/pull-requests/schemas';
import { err, ok, type Result } from '@emdash/shared';
import { createScope, KeyedMutex, type Disposable } from '@emdash/shared/concurrency';
import { log } from '@emdash/shared/logger';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import { observe, peek, type Readable } from '@emdash/wire/state';
import {
  normalizeRepositoryUrl,
  type PullRequestsRuntimeClient,
} from '@core/services/pull-requests/api';
import type { PullRequestSyncIdentity } from './sync-identity';

type PullRequestsRegistrationClient = Pick<
  PullRequestsRuntimeClient,
  'registerRepository' | 'unregisterRepository' | 'releaseRepository' | 'refreshRepository'
>;

/**
 * The blessed per-project account resolution (spec: github-git-settings §2).
 * Success carries the effective account row id; failures are discriminated so
 * sync-identity requests can fail closed with an honest status. The `type`
 * field is consumed structurally to stay decoupled from the GitHub feature's
 * error taxonomy.
 */
type ProjectAccountResolution = Result<
  { accountId?: string },
  {
    type?: 'project_not_found' | 'unconfigured' | 'disabled' | 'account_selection_failed';
    message: string;
  }
>;

/** Readiness of the Host serving a project's repository. */
export type ProjectHostReadiness = {
  /** Identity of that Host (its connection id). A different key means the project moved Host. */
  key: string;
  ready(): boolean;
  /** Calls `handler` when the Host becomes ready; returns an unsubscribe. */
  onReady(handler: () => void): () => void;
};

export type ProjectProviderMatchAttached = {
  hasRepository: boolean;
  host: { type: 'local' | 'remote' };
  getRemoteUrls(): Promise<string[]>;
};

export type ProjectProviderMatchDeps = {
  requireAttached(projectId: string): Result<ProjectProviderMatchAttached, { type: string }>;
  isRemoteHostReady(host: ProjectProviderMatchAttached['host']): boolean;
  getProviderKnownHosts(providerId: string): string[] | undefined;
  getOtherProvidersKnownHosts(providerId: string): string[];
  listAccountHosts(providerId: string): Promise<Array<string | undefined>>;
};

/**
 * Decides whether an open project may route a remote through `providerId`.
 * An offline remote Host (`host-unavailable` or not yet ready) returns `true`
 * so the pending account refresh is retained until the Host returns.
 */
export async function projectMayUseProvider(
  deps: ProjectProviderMatchDeps,
  projectId: string,
  providerId: string
): Promise<boolean> {
  const attached = deps.requireAttached(projectId);
  if (!attached.success) return attached.error.type === 'host-unavailable';
  if (!attached.data.hasRepository) return false;
  if (attached.data.host.type === 'remote' && !deps.isRemoteHostReady(attached.data.host)) {
    return true;
  }
  try {
    const remoteUrls = await attached.data.getRemoteUrls();
    if (remoteUrls.length === 0) return false;

    const knownHosts = deps.getProviderKnownHosts(providerId);
    if (!knownHosts) return false;
    const providerHosts = new Set(knownHosts.map(normalizeRepositoryHost));
    for (const host of await deps.listAccountHosts(providerId)) {
      if (host) providerHosts.add(normalizeRepositoryHost(host));
    }
    const otherProviderHosts = new Set(
      deps.getOtherProvidersKnownHosts(providerId).map(normalizeRepositoryHost)
    );

    return remoteUrls.some((url) => {
      const host = parseRepositoryRef(url)?.host;
      return !host || providerHosts.has(host) || !otherProviderHosts.has(host);
    });
  } catch {
    // A stale Host or account inventory should not drop an account refresh.
    return true;
  }
}

export type ProjectHostReadinessDeps = {
  requireAttached(projectId: string): Result<{ host: HostRef }, { type: string; host?: HostRef }>;
  hostAvailabilityState(host: HostRef): Readable<{ kind: string }>;
};

/**
 * Resolves Host readiness for a remote project even when `requireAttached`
 * currently fails with `host-unavailable`, so account refreshes defer while
 * the Host is offline instead of running and unregistering the repository.
 */
export function projectHostReadiness(
  deps: ProjectHostReadinessDeps,
  projectId: string
): ProjectHostReadiness | undefined {
  const attached = deps.requireAttached(projectId);
  const host = attached.success
    ? attached.data.host
    : attached.error.type === 'host-unavailable'
      ? attached.error.host
      : undefined;
  if (!host || host.type !== 'remote') return undefined;
  const availability = deps.hostAvailabilityState(host);
  return {
    key: host.id,
    ready: () => peek(availability).kind === 'ready',
    onReady: (handler) => {
      const scope = createScope({ label: 'pull-requests-host-ready' });
      observe(
        availability,
        (snapshot) => {
          if (snapshot.value?.kind === 'ready') handler();
        },
        { scope }
      );
      return () => void scope.dispose();
    },
  };
}

/** Upper bound of the random delay before deferred refreshes resume after a Host returns. */
export const DEFERRED_REFRESH_JITTER_MS = 2_000;
const FAILED_REMOTE_REFRESH_RETRY_BASE_MS = 1_000;
const FAILED_REMOTE_REFRESH_RETRY_CAP_MS = 30_000;

type DeferredRefresh = {
  /** The Host the episode waits for. */
  key: string;
  count: number;
  since: number;
  stop: () => void;
  timer: TimerHandle | undefined;
};

type PullRequestsRegistrationOptions = {
  getClient: () => Promise<PullRequestsRegistrationClient>;
  onProjectOpened(handler: (projectId: string) => void): () => void;
  onProjectClosed(handler: (projectId: string) => void): () => void;
  onWorkerReady(handler: () => void): () => void;
  onResume(handler: () => void): () => void;
  subscribeToProjectRemotes(projectId: string, handler: () => void): (() => void) | undefined;
  resolveProjectRepositoryUrls(projectId: string): Promise<string[]>;
  resolveProjectAuthContext(
    projectId: string,
    integrationId: string
  ): Promise<ProjectAccountResolution>;
  /**
   * The project's Host readiness; undefined when its Host is always available (local). While a
   * remote Host is not ready, refreshes wait for it instead of failing and retrying.
   */
  hostReadiness?(projectId: string): ProjectHostReadiness | undefined;
  /**
   * Fires when a Host identity is removed or replaced (keyed like `ProjectHostReadiness.key`).
   * Deferred refreshes waiting on that Host are re-evaluated instead of waiting on it forever.
   */
  onHostInvalidated?(handler: (key: string) => void): () => void;
  /** Fires when integration accounts change so open projects re-resolve routable remotes. */
  onAccountsChanged?(handler: (providerId: string) => void): () => void;
  /** Identifies projects that may route a remote through the changed provider. */
  projectUsesProvider?(projectId: string, providerId: string): Promise<boolean>;
  clock?: Clock;
  random?: () => number;
};

/**
 * Tells the pull-request worker *what* to sync (repository URLs per open
 * project) and answers its per-sync "as whom" requests through the blessed
 * resolver (spec: github-git-settings §8). No account is pushed into the
 * worker — each sync resolves the current account. Account events also
 * refresh routing and trigger a sync for repositories already registered.
 */
export class PullRequestsRegistration implements Disposable {
  private readonly openProjects = new Set<string>();
  private readonly resolvingProjects = new Map<string, object>();
  private readonly pendingAccountRefresh = new Set<string>();
  private readonly projectRepositoryUrls = new Map<string, string[]>();
  private readonly repositoryUnsubscribes = new Map<string, () => void>();
  private readonly repositoryLifecycle = new KeyedMutex();
  private readonly deferred = new Map<string, DeferredRefresh>();
  private readonly failedRemoteRefreshRetries = new Map<string, TimerHandle>();
  private readonly failedRemoteRefreshAttempts = new Map<string, number>();
  private unsubscribes: Array<() => void> = [];
  private replayGeneration = 0;

  constructor(private readonly options: PullRequestsRegistrationOptions) {}

  initialize(): void {
    if (this.unsubscribes.length > 0) return;
    this.unsubscribes = [
      this.options.onResume(() => {
        void this.refreshAfterResume().catch((error) => {
          log.warn('PullRequestsRegistration: failed to refresh after resume', {
            error: String(error),
          });
        });
      }),
      this.options.onWorkerReady(() => {
        void this.replayRegistrations(++this.replayGeneration).catch((error) => {
          log.warn('PullRequestsRegistration: failed to restore repository interest', {
            error: String(error),
          });
        });
      }),
      this.options.onProjectOpened((projectId) => {
        void this.onProjectOpened(projectId).catch((error) => {
          log.warn('PullRequestsRegistration: failed to handle project open', {
            projectId,
            error: String(error),
          });
        });
      }),
      this.options.onProjectClosed((projectId) => {
        void this.onProjectClosed(projectId).catch((error) => {
          log.warn('PullRequestsRegistration: failed to handle project close', {
            projectId,
            error: String(error),
          });
        });
      }),
      ...(this.options.onHostInvalidated
        ? [this.options.onHostInvalidated((key) => this.hostInvalidated(key))]
        : []),
      ...(this.options.onAccountsChanged
        ? [
            this.options.onAccountsChanged((providerId) => {
              void this.refreshAllProjects(providerId).catch((error) => {
                log.warn('PullRequestsRegistration: failed to refresh after account change', {
                  error: String(error),
                });
              });
            }),
          ]
        : []),
    ];
  }

  dispose(): void {
    this.replayGeneration++;
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    this.unsubscribes = [];
    for (const unsubscribe of this.repositoryUnsubscribes.values()) unsubscribe();
    this.repositoryUnsubscribes.clear();
    for (const projectId of [...this.deferred.keys()]) this.cancelDeferred(projectId);
    for (const timer of this.failedRemoteRefreshRetries.values()) void timer.dispose();
    this.failedRemoteRefreshRetries.clear();
    this.failedRemoteRefreshAttempts.clear();
    this.openProjects.clear();
    this.resolvingProjects.clear();
    this.pendingAccountRefresh.clear();
    this.projectRepositoryUrls.clear();
  }

  async refreshOpenProject(projectId: string): Promise<void> {
    if (!this.openProjects.has(projectId)) return;
    await this.refreshProject(projectId);
  }

  private async refreshAllProjects(providerId?: string): Promise<void> {
    const refreshed = new Set<string>();
    const projectIds = await Promise.all(
      [...this.openProjects].map(async (projectId) => {
        if (!providerId || !this.options.projectUsesProvider) return projectId;
        try {
          return (await this.options.projectUsesProvider(projectId, providerId)) ? projectId : null;
        } catch {
          return projectId;
        }
      })
    );
    const affectedProjectIds = projectIds.filter(
      (projectId): projectId is string => projectId !== null && this.openProjects.has(projectId)
    );
    for (const id of affectedProjectIds) this.pendingAccountRefresh.add(id);
    await Promise.all(affectedProjectIds.map((id) => this.refreshProject(id, refreshed)));
  }

  private async replayRegistrations(generation: number): Promise<void> {
    const client = await this.options.getClient();
    const urls = new Set([...this.projectRepositoryUrls.values()].flat());
    await Promise.all(
      [...urls].map((repositoryUrl) =>
        this.repositoryLifecycle.runExclusive(repositoryUrl, async () => {
          if (generation !== this.replayGeneration || !this.isReferenced(repositoryUrl)) return;
          const result = await client.registerRepository({ repositoryUrl });
          if (!result.success) {
            log.warn('PullRequestsRegistration: failed to restore repository interest', {
              repositoryUrl,
              error: result.error,
            });
          }
          if (!this.isReferenced(repositoryUrl)) await client.releaseRepository({ repositoryUrl });
        })
      )
    );
  }

  private async refreshAfterResume(): Promise<void> {
    const client = await this.options.getClient();
    if (this.unsubscribes.length === 0) return;
    const urls = new Set([...this.projectRepositoryUrls.values()].flat());
    await Promise.all(
      [...urls].map((repositoryUrl) =>
        client.refreshRepository({ repositoryUrl, policy: 'if-stale' })
      )
    );
  }

  async onProjectOpened(projectId: string): Promise<void> {
    this.openProjects.add(projectId);
    this.subscribeToRepository(projectId);
    await this.refreshProject(projectId);
  }

  async onProjectClosed(projectId: string): Promise<void> {
    await this.cancelUnreferenced(this.stopTrackingProject(projectId) ?? []);
  }

  private stopTrackingProject(projectId: string): string[] | undefined {
    this.openProjects.delete(projectId);
    this.resolvingProjects.delete(projectId);
    this.pendingAccountRefresh.delete(projectId);
    this.cancelDeferred(projectId);
    this.clearFailedRemoteRefreshRetry(projectId);
    this.repositoryUnsubscribes.get(projectId)?.();
    this.repositoryUnsubscribes.delete(projectId);
    const removedUrls = this.projectRepositoryUrls.get(projectId);
    this.projectRepositoryUrls.delete(projectId);
    return removedUrls;
  }

  async refreshProject(
    projectId: string,
    refreshedAfterAccountChange?: Set<string>
  ): Promise<void> {
    const attempt = {};
    this.resolvingProjects.set(projectId, attempt);
    const isCurrent = () => this.resolvingProjects.get(projectId) === attempt;
    let repositoryUrls: string[] | undefined;
    try {
      if (this.deferWhileHostUnavailable(projectId)) return;
      repositoryUrls = await this.resolveRepositoryUrls(projectId, isCurrent);
      if (!isCurrent() || repositoryUrls === undefined) return;
    } finally {
      if (isCurrent()) this.resolvingProjects.delete(projectId);
    }

    const forceAfterAccountChange = this.pendingAccountRefresh.delete(projectId);
    const previousUrls = this.projectRepositoryUrls.get(projectId) ?? [];
    const wasAlreadyRegistered = new Set(repositoryUrls.filter((url) => this.isReferenced(url)));
    this.projectRepositoryUrls.set(projectId, repositoryUrls);
    try {
      if (repositoryUrls.length === 0) return;
      const client = await this.options.getClient();
      await Promise.all(
        repositoryUrls.map(async (repositoryUrl) => {
          await this.repositoryLifecycle.runExclusive(repositoryUrl, async () => {
            if (!this.isReferenced(repositoryUrl)) return;
            const result = await client.registerRepository({ repositoryUrl });
            if (!result.success) {
              log.warn('PullRequestsRegistration: failed to register repository', {
                projectId,
                repositoryUrl,
                error: result.error,
              });
            }
          });
          // Already-registered repositories may still be fresh under the old account.
          if (
            forceAfterAccountChange &&
            wasAlreadyRegistered.has(repositoryUrl) &&
            this.isReferenced(repositoryUrl) &&
            !refreshedAfterAccountChange?.has(repositoryUrl)
          ) {
            refreshedAfterAccountChange?.add(repositoryUrl);
            await client.refreshRepository({ repositoryUrl, policy: 'force' });
          }
        })
      );
    } finally {
      await this.cancelUnreferenced(previousUrls.filter((url) => !repositoryUrls.includes(url)));
    }
  }

  /**
   * Answers the worker's per-sync "as whom" request: the effective account of
   * an open project referencing the repository, resolved through the blessed
   * resolver at call time. Fails closed — an unresolvable account (or a
   * repository no open project references) yields an error, never a fallback
   * identity.
   */
  async resolveSyncIdentity(
    repositoryUrl: string,
    integrationId: string
  ): Promise<Result<PullRequestSyncIdentity, PullRequestAuthError>> {
    const host = parseRepositoryRef(repositoryUrl)?.host ?? 'unknown';
    const projectIds = [...this.projectRepositoryUrls.entries()]
      .filter(([, urls]) => urls.includes(repositoryUrl))
      .map(([projectId]) => projectId);
    if (projectIds.length === 0) {
      return err({
        type: 'account_unresolvable',
        host,
        message: 'No open project references this repository.',
      });
    }
    let failure: { type?: string; message: string } | undefined;
    for (const projectId of projectIds) {
      const resolved = await this.options.resolveProjectAuthContext(projectId, integrationId);
      if (resolved.success) {
        // The blessed resolver returns an account on success; treat a missing
        // id defensively as "keep looking" rather than an implicit default.
        if (resolved.data.accountId) {
          return ok({ integrationId, accountId: resolved.data.accountId });
        }
        continue;
      }
      failure ??= resolved.error;
    }
    return err(mapProjectAccountError(host, integrationId, failure));
  }

  async deleteProjectData(projectId: string): Promise<void> {
    const repositoryUrls =
      this.stopTrackingProject(projectId) ?? (await this.resolveRepositoryUrls(projectId)) ?? [];
    const client = await this.options.getClient();
    await Promise.all(
      repositoryUrls.map((repositoryUrl) =>
        this.repositoryLifecycle.runExclusive(repositoryUrl, async () => {
          if (this.isReferenced(repositoryUrl)) return;
          const result = await client.unregisterRepository({ repositoryUrl });
          if (!result.success) {
            log.warn('PullRequestsRegistration: failed to unregister deleted project repository', {
              projectId,
              repositoryUrl,
              error: result.error,
            });
          }
        })
      )
    );
  }

  private subscribeToRepository(projectId: string): void {
    if (this.repositoryUnsubscribes.has(projectId)) return;
    const unsubscribe = this.options.subscribeToProjectRemotes(projectId, () => {
      void this.refreshProject(projectId).catch((error) => {
        log.warn('PullRequestsRegistration: failed to refresh changed remotes', {
          projectId,
          error: String(error),
        });
      });
    });
    if (unsubscribe) this.repositoryUnsubscribes.set(projectId, unsubscribe);
  }

  /** Resolved URLs, or undefined when the Host became unavailable and the refresh was deferred. */
  private async resolveRepositoryUrls(
    projectId: string,
    isCurrent?: () => boolean
  ): Promise<string[] | undefined> {
    try {
      // Keyed like the worker, so clones that differ only in spelling share one registration.
      const urls = await this.options.resolveProjectRepositoryUrls(projectId);
      if (!isCurrent || isCurrent()) this.clearFailedRemoteRefreshRetry(projectId);
      return [...new Set(urls.map((url) => normalizeRepositoryUrl(url) ?? url))];
    } catch (error) {
      if (isCurrent && (!isCurrent() || this.deferWhileHostUnavailable(projectId)))
        return undefined;
      if (!this.failedRemoteRefreshAttempts.has(projectId))
        log.warn('PullRequestsRegistration: failed to resolve project remotes', {
          projectId,
          error: String(error),
        });
      this.scheduleFailedRemoteRefreshRetry(projectId);
      return undefined;
    }
  }

  private scheduleFailedRemoteRefreshRetry(projectId: string): void {
    if (this.failedRemoteRefreshRetries.has(projectId)) return;
    const attempt = (this.failedRemoteRefreshAttempts.get(projectId) ?? 0) + 1;
    this.failedRemoteRefreshAttempts.set(projectId, attempt);
    const clock = this.options.clock ?? systemClock;
    const delay = Math.min(
      FAILED_REMOTE_REFRESH_RETRY_CAP_MS,
      FAILED_REMOTE_REFRESH_RETRY_BASE_MS * 2 ** (attempt - 1)
    );
    const timer = clock.schedule(
      delay,
      () => {
        this.failedRemoteRefreshRetries.delete(projectId);
        if (!this.openProjects.has(projectId)) return;
        void this.refreshProject(projectId).catch(() => {});
      },
      { unref: true }
    );
    this.failedRemoteRefreshRetries.set(projectId, timer);
  }

  private clearFailedRemoteRefreshRetry(projectId: string): void {
    const timer = this.failedRemoteRefreshRetries.get(projectId);
    if (timer) {
      this.failedRemoteRefreshRetries.delete(projectId);
      void timer.dispose();
    }
    this.failedRemoteRefreshAttempts.delete(projectId);
  }

  /**
   * Defers a refresh while the project's Host is not ready. Repeated refreshes in one unavailable
   * episode coalesce; when the Host returns, one refresh runs after a random delay (so many
   * projects on one Host do not all resolve at once) and one warning reports the count.
   */
  private deferWhileHostUnavailable(projectId: string): boolean {
    const readiness = this.options.hostReadiness?.(projectId);
    const existing = this.deferred.get(projectId);
    if (!readiness || readiness.ready()) {
      // This refresh runs now; a pending episode would only repeat it.
      if (existing) this.cancelDeferred(projectId);
      return false;
    }
    if (existing?.key === readiness.key) {
      existing.count += 1;
      return true;
    }
    // The project now lives on a different Host: wait for that one, not the old one.
    if (existing) this.cancelDeferred(projectId);
    const clock = this.options.clock ?? systemClock;
    const episode: DeferredRefresh = {
      key: readiness.key,
      count: (existing?.count ?? 0) + 1,
      since: existing?.since ?? clock.now(),
      stop: () => {},
      timer: undefined,
    };
    this.deferred.set(projectId, episode);
    const resume = () => {
      if (this.deferred.get(projectId) !== episode || episode.timer) return;
      const jitterMs = Math.floor(
        (this.options.random ?? Math.random)() * DEFERRED_REFRESH_JITTER_MS
      );
      episode.timer = clock.schedule(
        jitterMs,
        () => {
          if (this.deferred.get(projectId) !== episode) return;
          this.deferred.delete(projectId);
          episode.stop();
          log.warn(
            'PullRequestsRegistration: deferred remote refreshes while the host was unavailable',
            {
              projectId,
              deferred: episode.count,
              unavailableMs: clock.now() - episode.since,
            }
          );
          void this.refreshProject(projectId).catch((error) => {
            log.warn('PullRequestsRegistration: failed to refresh after the host returned', {
              projectId,
              error: String(error),
            });
          });
        },
        { unref: true }
      );
    };
    episode.stop = readiness.onReady(resume);
    return true;
  }

  /**
   * A Host identity was removed or replaced. Episodes waiting on it are re-evaluated: one whose
   * project no longer resolves to a remote Host is dropped (the next open or remote change
   * refreshes it), and any other refreshes now if its Host is ready or waits on its current Host.
   */
  private hostInvalidated(key: string): void {
    for (const [projectId, episode] of [...this.deferred]) {
      if (episode.key !== key) continue;
      this.cancelDeferred(projectId);
      if (!this.options.hostReadiness?.(projectId)) continue;
      void this.refreshProject(projectId).catch((error) => {
        log.warn('PullRequestsRegistration: failed to refresh after a host change', {
          projectId,
          error: String(error),
        });
      });
    }
  }

  private cancelDeferred(projectId: string): void {
    const episode = this.deferred.get(projectId);
    if (!episode) return;
    this.deferred.delete(projectId);
    episode.stop();
    void episode.timer?.dispose();
  }

  private async cancelUnreferenced(repositoryUrls: string[]): Promise<void> {
    if (repositoryUrls.length === 0) return;
    const client = await this.options.getClient();
    await Promise.all(
      repositoryUrls.map((repositoryUrl) =>
        this.repositoryLifecycle.runExclusive(repositoryUrl, async () => {
          if (this.isReferenced(repositoryUrl)) return;
          await client.releaseRepository({ repositoryUrl });
        })
      )
    );
  }

  private isReferenced(repositoryUrl: string): boolean {
    return [...this.projectRepositoryUrls.values()].some((urls) => urls.includes(repositoryUrl));
  }
}

function mapProjectAccountError(
  host: string,
  integrationId: string,
  failure: { type?: string; message: string } | undefined
): PullRequestAuthError {
  const providerName = integrationPluginRegistry.get(integrationId)?.metadata.name ?? integrationId;
  switch (failure?.type) {
    case 'unconfigured':
      return {
        type: 'auth_required',
        host,
        message: failure.message,
        hint: `Connect a ${providerName} account from settings.`,
      };
    case 'disabled':
      return { type: 'integration_disabled', host, message: failure.message };
    default:
      return {
        type: 'account_unresolvable',
        host,
        message: failure?.message ?? `No ${providerName} account resolved for this repository.`,
      };
  }
}
