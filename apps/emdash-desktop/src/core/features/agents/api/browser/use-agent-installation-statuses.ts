import type {
  HostDependencyError,
  ResolvedHostDependency,
} from '@emdash/core/primitives/host-dependencies/api';
import { hostRefKey, type HostRef } from '@emdash/core/primitives/host/api';
import {
  isRuntimeResolveError,
  type RuntimeResolveError,
} from '@emdash/core/services/runtime-broker/api';
import type { AgentProviderId } from '@emdash/plugins/agents/types';
import type { Result } from '@emdash/shared';
import { toast } from '@emdash/ui/react/primitives';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { getAgentsClient, unwrapAgentsResult } from '@core/features/agents/api/browser/client';
import { AGENTS_METADATA_QUERY_KEY, useAgents } from '@core/features/agents/api/browser/use-agents';
import type {
  AgentInstallationStatus,
  AgentInstallError,
  AgentPayload,
  DependencyStatus,
  HostDependencySelection,
  Installation,
  InstallMethod,
  SelectedSource,
} from '@core/primitives/agents/api';
import { getHostDependencyErrorMessage } from '@core/primitives/host-dependencies/browser/error-message';
import {
  type DependencyOperationFailure,
  useDependencyOperationFailures,
} from '@core/primitives/host-dependencies/browser/use-dependency-operation-failures';
import { runDesktopLiveJob } from '@core/primitives/wire/browser/run-live-job';
import { agentsContract } from '../contract';

function statusQueryKey(host: HostRef) {
  return ['agents', 'status', hostRefKey(host)] as const;
}

function installKey(host: HostRef) {
  return ['agents', 'install', hostRefKey(host)] as const;
}

type OpVars = { id: AgentProviderId; method?: InstallMethod; elevate?: boolean };
const selectOpVars = (mutation: { state: { variables?: unknown } }) =>
  mutation.state.variables as OpVars | undefined;

export function useAgentInstallationStatuses(host: HostRef) {
  const queryClient = useQueryClient();
  const installFailureMap = useDependencyOperationFailures();
  const key = statusQueryKey(host);
  const { data: agents } = useAgents(host);
  const agentNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agents ?? []) map.set(agent.id, agent.name);
    return map;
  }, [agents]);
  const nameOf = useCallback((id: string) => agentNameMap.get(id) ?? id, [agentNameMap]);

  const query = useQuery<AgentInstallationStatus[], RuntimeResolveError>({
    queryKey: key,
    queryFn: async () =>
      unwrapAgentsResult((await getAgentsClient()).listAgentInstallationStatus({ host })),
    staleTime: 30_000,
  });

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: key });
  }, [key, queryClient]);

  const handleInstallResult = useCallback(
    (result: Result<AgentInstallationStatus, AgentInstallError>, variables: OpVars) => {
      invalidate();
      const name = nameOf(variables.id);
      if (result.success) {
        installFailureMap.clearFailure(variables.id);
        toast(`${name} successfully installed`);
        return;
      }

      const permissionError = result.error.type === 'permission-denied' ? result.error : null;
      if (permissionError) {
        installFailureMap.setFailure(variables.id, {
          error: permissionError,
          method: variables.method,
        });
        toast('Permission denied', {
          description: 'See the install panel for retry and recovery options.',
        });
        return;
      }

      installFailureMap.clearFailure(variables.id);
      toast.error(`Failed to install ${name}`, {
        description: getHostDependencyErrorMessage(result.error),
      });
    },
    [installFailureMap, invalidate, nameOf]
  );

  const installMutation = useMutation<
    Result<AgentInstallationStatus, AgentInstallError>,
    RuntimeResolveError,
    OpVars
  >({
    mutationKey: installKey(host),
    mutationFn: async ({ id, method, elevate }) => {
      const client = await getAgentsClient();
      const result = await runDesktopLiveJob(agentsContract.install, client.install, {
        host,
        id,
        method,
        elevate,
      });
      if (!result.success && isRuntimeResolveError(result.error)) throw result.error;
      return result as Result<AgentInstallationStatus, AgentInstallError>;
    },
    onSuccess: handleInstallResult,
    onError: (_, variables) => {
      toast.error(`Failed to install ${nameOf(variables.id)}`);
    },
  });

  const setUsedMutation = useMutation<
    void,
    RuntimeResolveError | HostDependencyError,
    { id: string; selection: HostDependencySelection }
  >({
    mutationFn: async ({ id, selection }) =>
      unwrapAgentsResult((await getAgentsClient()).setUsedInstallation({ host, id, selection })),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: key }),
        queryClient.invalidateQueries({
          queryKey: [...AGENTS_METADATA_QUERY_KEY, hostRefKey(host)],
        }),
      ]);
    },
  });

  const probeAllMutation = useMutation<void, RuntimeResolveError, void>({
    mutationFn: async () => unwrapAgentsResult((await getAgentsClient()).probeAll({ host })),
    onSuccess: invalidate,
  });

  return {
    ...query,
    install: installMutation.mutate,
    installFailures: installFailureMap.failures,
    dismissInstallFailure: installFailureMap.clearFailure,
    setUsedInstallation: setUsedMutation.mutateAsync,
    probeAll: probeAllMutation.mutateAsync,
    isInstalling: installMutation.isPending,
    installingMethod: installMutation.isPending ? installMutation.variables?.method : undefined,
  };
}

export type HostDependencyInstallation = {
  runtimeError: RuntimeResolveError | null;
  data: AgentInstallationStatus | null;
  installations: Installation[];
  used: SelectedSource | undefined;
  status: DependencyStatus;
  isInstalling: boolean;
  installingMethod: InstallMethod | undefined;
  installFailure: DependencyOperationFailure | null;
  install(method: InstallMethod, elevate?: boolean): Promise<void>;
  dismissInstallFailure(): void;
  setUsed(selection: HostDependencySelection): Promise<void>;
  /** Rejects when it fails, and settles even after the caller unmounts. */
  refresh(): Promise<void>;
  resolve(selection?: HostDependencySelection): Promise<ResolvedHostDependency>;
};

export function useAgentInstallationStatus(
  id: string,
  host: HostRef,
  agentPayload?: AgentPayload
): HostDependencyInstallation {
  const {
    data: statuses,
    error: runtimeError,
    install: installMutate,
    installFailures,
    dismissInstallFailure,
    setUsedInstallation,
    probeAll,
  } = useAgentInstallationStatuses(host);

  const { isPending: isInstalling, method: installingMethod } = usePendingInstall(host, id);
  const installFailure = installFailures[id] ?? null;

  const statusEntry = statuses?.find((status) => status.id === id) ?? null;
  const installations = useMemo<Installation[]>(() => {
    if (statusEntry) return statusEntry.installations;
    if (!agentPayload) return [];
    const syntheticPath = agentPayload.command;
    return [
      {
        id: syntheticPath ?? 'auto',
        realpath: syntheticPath ?? 'auto',
        pathEntry: syntheticPath,
        isActive: true,
        provenance: { kind: 'unknown', confidence: 'inferred' } as const,
        status: agentPayload.status,
        version: agentPayload.version,
      },
    ];
  }, [statusEntry, agentPayload]);

  const used: SelectedSource | undefined = statusEntry?.used ?? agentPayload?.used;
  const status: DependencyStatus = statusEntry?.status ?? agentPayload?.status ?? 'missing';

  const install = useCallback(
    (method: InstallMethod, elevate?: boolean) =>
      new Promise<void>((resolve) => {
        installMutate(
          { id: id as AgentProviderId, method, elevate },
          { onSettled: () => resolve() }
        );
      }),
    [installMutate, id]
  );

  const setUsed = useCallback(
    (selection: HostDependencySelection) => setUsedInstallation({ id, selection }),
    [setUsedInstallation, id]
  );

  const refresh = useCallback(() => probeAll(), [probeAll]);

  const resolve = useCallback(
    async (selection?: HostDependencySelection) =>
      unwrapAgentsResult(
        (await getAgentsClient()).resolveInstallation({
          host,
          id: id as AgentProviderId,
          selection,
        })
      ),
    [host, id]
  );

  return {
    runtimeError,
    data: statusEntry,
    installations,
    used,
    status,
    isInstalling,
    installingMethod,
    installFailure,
    install,
    dismissInstallFailure: () => dismissInstallFailure(id),
    setUsed,
    refresh,
    resolve,
  };
}

function usePendingInstall(host: HostRef, id: string) {
  const pending = useMutationState({
    filters: { mutationKey: installKey(host), status: 'pending' },
    select: selectOpVars,
  });
  const variables = pending.find((candidate) => candidate?.id === id);
  return { isPending: !!variables, method: variables?.method };
}
