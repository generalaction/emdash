import type {
  HostDependencyError,
  HostDependencySelection,
} from '@emdash/core/primitives/host-dependencies/api';
import type {
  DependencyId,
  HostDependencyOperationProgress,
  HostDependencySnapshot,
} from '@emdash/core/services/host-dependencies/node';
import { hostDependenciesContract } from '@emdash/core/services/host-dependencies/node';
import type { HostDependenciesContract } from '@emdash/core/services/host-dependencies/node';
import type { AgentProviderId } from '@emdash/plugins/agents/types';
import { err, ok, type Result } from '@emdash/shared';
import type { ContractClient } from '@emdash/wire/rpc';
import type { InstallMethod } from '@core/primitives/agents/api';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';
import { runRuntimeLiveJob } from '@core/services/runtime-clients/node/live-job';
import type { ProviderOverrideSettings } from '@core/services/settings/node/provider-settings-service';
import { toAgentUpdateError } from './agent-error-mapping';
import {
  buildAgentMetadataList,
  buildAgentPayload,
  buildAgentPayloads,
  toAgentInstallationStatus,
} from './agent-payload-builder';

export type HostDependenciesClient = ContractClient<HostDependenciesContract>;
export type AgentOperationContext = {
  signal?: AbortSignal;
  progress?: (progress: HostDependencyOperationProgress) => void;
};

export function createAgentOperations(dependencies: {
  ensureAgentDependenciesProbed(manager: HostDependenciesClient): Promise<void>;
  providerOverrideSettings: ProviderOverrideSettings;
}) {
  const { ensureAgentDependenciesProbed, providerOverrideSettings } = dependencies;
  return {
    list: async (connectionId: string | undefined, manager: HostDependenciesClient) => {
      const snapshot = await snapshotFor(manager);
      return buildAgentPayloads(providerOverrideSettings, snapshot, connectionId);
    },

    get: async (id: string, connectionId: string | undefined, manager: HostDependenciesClient) => {
      const snapshot = await snapshotFor(manager);
      return buildAgentPayload(providerOverrideSettings, id, snapshot, connectionId);
    },

    listAgentInstallationStatus: async (
      connectionId: string | undefined,
      manager: HostDependenciesClient
    ) => {
      const snapshot = await snapshotFor(manager);
      return Object.values(snapshot.dependencies)
        .filter((view) => view.definition.category === 'agent')
        .map((view) => toAgentInstallationStatus(view.definition.id, connectionId, view));
    },

    update: async (
      id: AgentProviderId,
      connectionId: string | undefined,
      method: InstallMethod | undefined,
      elevate: boolean | undefined,
      manager: HostDependenciesClient,
      context: AgentOperationContext = {}
    ) => {
      const result = method
        ? await runRuntimeLiveJob(
            hostDependenciesContract.runInstallCommand,
            manager.runInstallCommand,
            { id, method, elevate, commandKind: 'update' },
            context.progress,
            { signal: context.signal }
          )
        : await runRuntimeLiveJob(
            hostDependenciesContract.runSelfUpdateCommand,
            manager.runSelfUpdateCommand,
            { id },
            context.progress,
            { signal: context.signal }
          );
      if (result.success) {
        return ok(toAgentInstallationStatus(id, connectionId, result.data));
      }
      return err(toAgentUpdateError(result.error, id));
    },

    install: async (
      id: AgentProviderId,
      connectionId: string | undefined,
      method: InstallMethod | undefined,
      elevate: boolean | undefined,
      manager: HostDependenciesClient,
      context: AgentOperationContext = {}
    ) => {
      const result = await runRuntimeLiveJob(
        hostDependenciesContract.runInstallCommand,
        manager.runInstallCommand,
        { id, method, elevate },
        context.progress,
        { signal: context.signal }
      );
      if (result.success) {
        return ok(toAgentInstallationStatus(id, connectionId, result.data));
      }
      return err(result.error);
    },

    getSettings: async (id: string) => {
      return providerOverrideSettings.getItemWithMeta(id);
    },

    updateSettings: (id: string, config: Partial<ProviderCustomConfig>): Promise<void> =>
      providerOverrideSettings.updateItem(id, config),

    setUsedInstallation: async (
      id: DependencyId,
      selection: HostDependencySelection,
      manager: HostDependenciesClient
    ): Promise<Result<void, HostDependencyError>> => {
      const result = await manager.snapshot.mutate('setSelection', {
        key: undefined,
        input: { id, selection },
      });
      return result.success ? ok() : err(result.error);
    },

    resolveInstallation: async (
      id: DependencyId,
      selection: HostDependencySelection | undefined,
      manager: HostDependenciesClient
    ) => {
      return manager.resolver.resolve(selection === undefined ? { id } : { id, selection });
    },

    probeAll: async (manager: HostDependenciesClient) => {
      await ensureAgentDependenciesProbed(manager);
    },

    listMetadata: async () => {
      return buildAgentMetadataList();
    },
  };
}

export type AgentOperations = ReturnType<typeof createAgentOperations>;

async function snapshotFor(manager: HostDependenciesClient): Promise<HostDependencySnapshot> {
  const snapshot = await manager.snapshot.state(undefined, 'current').snapshot();
  return snapshot.data;
}
