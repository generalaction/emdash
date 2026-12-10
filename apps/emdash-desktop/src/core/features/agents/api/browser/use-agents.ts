import { hostRefKey, type HostRef } from '@emdash/core/primitives/host/api';
import type { RuntimeResolveError } from '@emdash/core/services/runtime-broker/api';
import { useQuery } from '@tanstack/react-query';
import { getAgentsClient, unwrapAgentsResult } from '@core/features/agents/api/browser/client';
import { useSystemDependencySnapshot } from '@core/features/machines/api/browser/use-system-dependency-snapshot';
import type { AgentPayload } from '@core/primitives/agents/api';

export const AGENTS_METADATA_QUERY_KEY = ['agents', 'metadata'] as const;

function useDiscoveryGeneration(host: HostRef) {
  const { snapshot } = useSystemDependencySnapshot(
    host.type === 'remote' ? host.id : undefined,
    true
  );
  return snapshot?.generation;
}

export function useAgents(host: HostRef) {
  const generation = useDiscoveryGeneration(host);
  const query = useQuery<AgentPayload[], RuntimeResolveError>({
    queryKey: [
      ...AGENTS_METADATA_QUERY_KEY,
      hostRefKey(host),
      ...(generation === undefined ? [] : [generation]),
    ],
    queryFn: async () => unwrapAgentsResult((await getAgentsClient()).list({ host })),
    staleTime: 5 * 60 * 1000,
  });
  return { ...query, generation };
}

export function useAgent(id: string, host: HostRef) {
  const generation = useDiscoveryGeneration(host);
  return useQuery<AgentPayload | null, RuntimeResolveError>({
    queryKey: [
      ...AGENTS_METADATA_QUERY_KEY,
      hostRefKey(host),
      id,
      ...(generation === undefined ? [] : [generation]),
    ],
    queryFn: async () => unwrapAgentsResult((await getAgentsClient()).get({ host, id })),
    staleTime: 5 * 60 * 1000,
  });
}
