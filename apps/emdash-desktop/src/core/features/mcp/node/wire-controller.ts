import type { HostRef } from '@emdash/core/primitives/host/api';
import { err, type Result } from '@emdash/shared';
import type { LiveModelProvider } from '@emdash/wire/rpc';
import { createController, type CallMeta, type Controller } from '@emdash/wire/rpc';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import {
  readMcpProviderEnvs,
  type ProviderOverrideSettings,
} from '@core/services/settings/node/provider-settings-service';
import { mcpContract } from '../api';
import {
  throwMcpRuntimeResolveError,
  type McpHostRuntimesClient as HostRuntimesClient,
  type McpRuntimeBroker,
  type McpRuntimeResolveError as RuntimeResolveError,
} from '../api/runtime-adapter';

export type CreateMcpWireControllerOptions = Readonly<{
  runtimes: McpRuntimeBroker;
  providerSettings: ProviderOverrideSettings;
}>;

// Envs are read from Settings in main on every call; inputs are rebuilt field by field.
export function createMcpWireController(options: CreateMcpWireControllerOptions): Controller {
  const mcpEnvs = () => readMcpProviderEnvs(options.providerSettings);
  return createController(mcpContract, {
    servers: createServersModelProvider(options.runtimes, mcpEnvs),
    saveServer: ({ host, server }, meta) =>
      withAgentConfigResult(options.runtimes, host, async (client) =>
        client.saveMcpServer({ server, providerEnvs: await mcpEnvs() }, callOptions(meta))
      ),
    removeServer: ({ host, name }, meta) =>
      withAgentConfigResult(options.runtimes, host, async (client) =>
        client.removeMcpServer({ name, providerEnvs: await mcpEnvs() }, callOptions(meta))
      ),
    removeForAgent: ({ host, providerId, name, expectedConfigRoot }, meta) =>
      withAgentConfigResult(options.runtimes, host, async (client) => {
        // The host republishes the list itself, under the same lock as the removal.
        const input = { providerId, name, providerEnvs: await mcpEnvs(), expectedConfigRoot };
        return client.removeMcpForAgent(input, callOptions(meta));
      }),
    listForAgent: ({ host, providerId }, meta) =>
      withAgentConfigResult(options.runtimes, host, async (client) =>
        client.listMcpForAgent(
          { providerId, env: (await mcpEnvs())[providerId] },
          callOptions(meta)
        )
      ),
  });
}

function createServersModelProvider(
  runtimes: McpRuntimeBroker,
  mcpEnvs: () => Promise<Record<string, Record<string, string>>>
): LiveModelProvider<typeof mcpContract.servers> {
  return forwardLiveModel(mcpContract.servers, async (key, name) => {
    const runtime = await runtimes.client(key.host);
    if (!runtime.success) throwMcpRuntimeResolveError(runtime.error);
    await runtime.data.agentConfig.refreshMcpServers({ providerEnvs: await mcpEnvs() });
    return runtime.data.agentConfig.mcpServers.state(undefined, name).asLiveSource();
  });
}

async function withAgentConfigResult<T, E>(
  runtimes: McpRuntimeBroker,
  host: HostRef,
  work: (client: HostRuntimesClient['agentConfig']) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return await work(runtime.data.agentConfig);
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}
