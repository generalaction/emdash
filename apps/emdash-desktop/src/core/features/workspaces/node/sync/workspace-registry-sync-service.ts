import { hostRefKey, isLocalHostRef, type HostRef } from '@emdash/core/primitives/host/api';
import {
  workspaceRecordsSchema,
  workspaceRegistryContract,
} from '@emdash/core/runtimes/workspace-registry/api';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { observe, remote, whenReady } from '@emdash/wire/state';
import type { WorkspaceHostIdentity } from '@core/features/workspaces/api/node/registry';
import {
  HostRecordSnapshots,
  type HostRecordIndex,
} from '@core/features/workspaces/node/operations/workspace-cleanup';
import type { AppDb } from '@core/services/app-db/node/db';
import {
  applyWorkspaceRegistrySnapshot,
  WorkspaceIdentityConflictError,
} from './apply-workspace-registry-snapshot';

export interface WorkspaceRegistrySyncServiceOptions {
  db: AppDb;
  runtimes: RuntimeBroker;
  scope?: Scope;
  onError?: (context: string, error: unknown) => void;
}

/**
 * Converges the desktop workspace mirror toward each reachable host's registry (ADR
 * 0005) by subscribing to that host's `records` live model. The replica delivers the
 * authoritative initial state and re-delivers the full map on every host change, and
 * every delivery routes through the same idempotent snapshot transaction — diffs are
 * never load-bearing on their own, since a reconnect replays full initial state.
 *
 * Reachability is positive-assertion: an unresolvable host client attaches nothing and
 * sweeps nothing; cached rows keep serving reads until the host comes back.
 */
export class WorkspaceRegistrySyncService {
  private readonly attachments = new Map<string, Scope>();
  private readonly reportedIdentityConflicts = new Set<string>();
  private readonly snapshots = new HostRecordSnapshots();
  private disposed = false;

  constructor(private readonly options: WorkspaceRegistrySyncServiceOptions) {
    options.scope?.add(() => this.dispose());
  }

  async attachHost(host: HostRef): Promise<void> {
    if (this.disposed) return;
    this.detachHost(host);
    const client = await this.options.runtimes.client(host);
    if (!client.success) return;
    const key = hostRefKey(host);
    if (this.disposed || this.attachments.has(key)) return;

    const scope = createScope({ label: `workspace-registry-sync:${key}` });
    this.attachments.set(key, scope);
    const records = remote(
      workspaceRegistryContract.records,
      client.data.workspaceRegistry.records,
      { scope }
    );
    const list = records(undefined).states.list;
    const hostIdentity = hostIdentityFor(host);
    let chain = Promise.resolve();
    let identityFailed = false;
    observe(
      list,
      (snapshot) => {
        if (snapshot.status === 'loading' || identityFailed) return;
        // Only a live delivery confirms which ids the host holds. A failed or stale read
        // has no value or an old one, so it must not count as a snapshot for cleanup.
        const confirmed = snapshot.status === 'live';
        const parsed = workspaceRecordsSchema.parse(snapshot.value ?? {});
        chain = chain
          .then(async () => {
            await applyWorkspaceRegistrySnapshot({
              db: this.options.db,
              host: hostIdentity,
              records: parsed,
            });
            if (this.attachments.get(key) === scope) {
              if (confirmed) {
                this.snapshots.record(
                  host,
                  Object.values(parsed).map((record) => record.id)
                );
              } else {
                this.snapshots.forget(host);
              }
            }
          })
          .catch((error) => {
            // A failed delivery leaves the mirror unconfirmed: cleanup purges nothing here.
            this.snapshots.forget(host);
            if (error instanceof WorkspaceIdentityConflictError) {
              identityFailed = true;
              const fingerprint = error.fingerprint();
              if (!this.reportedIdentityConflicts.has(fingerprint)) {
                this.reportedIdentityConflicts.add(fingerprint);
                this.options.onError?.('workspace registry identity invariant', error);
              }
              if (this.attachments.get(key) === scope) this.attachments.delete(key);
              void scope.dispose();
              return;
            }
            this.options.onError?.('workspace registry snapshot sync', error);
          });
      },
      { scope }
    );
    await whenReady(list, { scope });
    await chain;
    if (this.attachments.get(key) !== scope) await scope.dispose();
  }

  /**
   * The ids in each attached host's latest applied snapshot. A host that is detached
   * or has not delivered yet has no entry, so cleanup purges none of its rows.
   */
  get hostRecords(): HostRecordIndex {
    return this.snapshots;
  }

  detachHost(host: HostRef): void {
    this.snapshots.forget(host);
    const scope = this.attachments.get(hostRefKey(host));
    if (!scope) return;
    this.attachments.delete(hostRefKey(host));
    void scope.dispose();
  }

  dispose(): void {
    this.disposed = true;
    this.snapshots.clear();
    for (const scope of this.attachments.values()) {
      void scope.dispose();
    }
    this.attachments.clear();
  }
}

function hostIdentityFor(host: HostRef): WorkspaceHostIdentity {
  return isLocalHostRef(host)
    ? { location: 'local', sshConnectionId: null }
    : { location: 'remote', sshConnectionId: host.id };
}
