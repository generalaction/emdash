import { hostRefKey, type HostRef } from '@emdash/core/primitives/host/api';
import type { RuntimeResolveError } from '@emdash/core/services/runtime-broker/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getAgentsClient, unwrapAgentsResult } from '@core/features/agents/api/browser/client';
import type { AgentSettings } from '@core/primitives/agents/api';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';

function agentSettingsQueryKey(id: string, host: HostRef) {
  return ['agents', 'settings', hostRefKey(host), id] as const;
}

export function useAgentSettings(id: string, host: HostRef) {
  const queryClient = useQueryClient();
  const queryKey = agentSettingsQueryKey(id, host);

  // Hooks status and the agent's MCP list depend on the provider env in these settings.
  const invalidate = () => {
    for (const key of [queryKey, ['agents', 'hooks-status'], ['mcp', 'agent']]) {
      void queryClient.invalidateQueries({ queryKey: key });
    }
  };

  const query = useQuery<AgentSettings | null, RuntimeResolveError>({
    queryKey,
    queryFn: async () => unwrapAgentsResult((await getAgentsClient()).getSettings({ host, id })),
    staleTime: 60_000,
  });

  // Each save replaces the whole config, so saves of one agent run one at a time, in order.
  // Otherwise a slow older save could overwrite a newer one.
  const scope = { id: queryKey.join(':') };

  const updateMutation = useMutation<void, RuntimeResolveError, Partial<ProviderCustomConfig>>({
    mutationFn: async (config) =>
      unwrapAgentsResult((await getAgentsClient()).updateSettings({ host, id, config })),
    onSuccess: invalidate,
    scope,
  });

  const resetMutation = useMutation<void, RuntimeResolveError, void>({
    mutationFn: async () => {
      const client = await getAgentsClient();
      const defaults = await unwrapAgentsResult(client.getDefaultSettings({ host, id }));
      if (defaults) {
        await unwrapAgentsResult(client.updateSettings({ host, id, config: defaults }));
      }
    },
    onSuccess: invalidate,
    scope,
  });

  const { data } = query;
  return {
    ...query,
    value: data?.value,
    defaults: data?.defaults,
    overrides: data?.overrides,
    isSaving: updateMutation.isPending || resetMutation.isPending,
    isOverridden: !!(data?.overrides && Object.keys(data.overrides).length > 0),
    isFieldOverridden: (field: keyof ProviderCustomConfig) =>
      !!(data?.overrides && field in data.overrides),
    update: updateMutation.mutate,
    updateAsync: updateMutation.mutateAsync,
    reset: resetMutation.mutate,
  };
}
