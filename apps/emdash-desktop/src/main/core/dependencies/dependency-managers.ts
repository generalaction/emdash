import type { HostDependenciesContract } from '@emdash/core/services/host-dependencies/node';
import type { ContractClient } from '@emdash/wire/rpc';

export type HostDependenciesClient = ContractClient<HostDependenciesContract>;

const pendingRefreshes = new WeakMap<HostDependenciesClient, Promise<void>>();

export function ensureAgentDependenciesProbed(manager: HostDependenciesClient): Promise<void> {
  const pending = pendingRefreshes.get(manager);
  if (pending) return pending;
  const refresh = manager.snapshot
    .mutate('refresh', { key: undefined, input: {} })
    .then((result) => {
      if (!result.success) throw new Error(JSON.stringify(result.error));
    })
    .finally(() => pendingRefreshes.delete(manager));
  pendingRefreshes.set(manager, refresh);
  return refresh;
}
