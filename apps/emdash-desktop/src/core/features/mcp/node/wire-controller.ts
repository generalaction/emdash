import { isLocalHostRef, type HostRef } from '@emdash/core/primitives/host/api';
import type { McpServer } from '@emdash/core/primitives/mcp/api';
import { err, ok, type Result } from '@emdash/shared';
import type { LiveModelProvider } from '@emdash/wire/rpc';
import { createController, type CallMeta, type Controller } from '@emdash/wire/rpc';
import { EMDASH_SELF_SERVER_NAME, isSelfServerEntry } from '@core/primitives/mcp/api';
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
  /**
   * Supplies the connection details for Emdash's own MCP server. The renderer
   * never sees or sends them: it saves the managed entry with only a provider
   * list, and this fills in the local URL and bearer token.
   */
  resolveSelfServer?: (providers: string[]) => Result<McpServer, string>;
}>;

// Envs are read from Settings in main on every call; inputs are rebuilt field by field.
export function createMcpWireController(options: CreateMcpWireControllerOptions): Controller {
  const mcpEnvs = () => readMcpProviderEnvs(options.providerSettings);
  return createController(mcpContract, {
    servers: createServersModelProvider(options.runtimes, mcpEnvs),
    saveServer: ({ host, server }, meta) => {
      const resolved = resolveServerToSave(options, host, server);
      if (!resolved.success) return Promise.resolve(resolved);
      return withAgentConfigResult(options.runtimes, host, async (client) =>
        client.saveMcpServer(
          { server: resolved.data, providerEnvs: await mcpEnvs() },
          callOptions(meta)
        )
      );
    },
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

/**
 * Emdash's own entry is saved by name only; everything else passes through.
 *
 * The match is on shape rather than a renderer-supplied flag: a server named
 * "emdash" counts as ours only when it is an HTTP entry with no URL yet (a fresh
 * save from the catalog) or one already pointing at our loopback endpoint. A
 * user who adds their own server called "emdash" with their own URL keeps it.
 *
 * Local host only: the server binds the desktop's loopback interface, so the
 * entry would be unreachable from a remote workspace server.
 */
function resolveServerToSave(
  options: CreateMcpWireControllerOptions,
  host: HostRef,
  server: McpServer
): Result<McpServer, { type: 'invalid-state'; message: string }> {
  if (server.name !== EMDASH_SELF_SERVER_NAME || !isLocalHostRef(host)) {
    return ok(server);
  }
  if (server.transport !== 'http' || (server.url && !isSelfServerEntry(server))) {
    return ok(server);
  }
  if (!options.resolveSelfServer) {
    return err({ type: 'invalid-state', message: 'The Emdash MCP server is not available' });
  }
  const resolved = options.resolveSelfServer(server.providers);
  if (!resolved.success) return err({ type: 'invalid-state', message: resolved.error });
  // Keep the user's own fields (enabled, timeout, cwd); replace only the
  // connection details the renderer cannot know.
  return ok({ ...server, ...resolved.data });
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
