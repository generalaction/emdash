import { sshConnectionIdOf, type HostRef } from '@emdash/core/primitives/host/api';
import { agentEnvFingerprint } from '@emdash/core/services/agent-plugins/api/plugins';
import type { AgentProviderId } from '@emdash/plugins/agents/types';
import { err, ok, type Result } from '@emdash/shared';
import { KeyedMutex } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import type { LiveModelProvider, LiveSource } from '@emdash/wire/rpc';
import { createController, type CallMeta, type Controller } from '@emdash/wire/rpc';
import type { AgentOperations } from '@core/features/agents/node/controller';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import {
  readMcpProviderEnvs,
  readProviderEnv,
  type ProviderOverrideSettings,
} from '@core/services/settings/node/provider-settings-service';
import { agentsContract } from '../api';
import {
  throwAgentsRuntimeResolveError,
  type AgentsDependencyId as DependencyId,
  type AgentsHostRuntimesClient as HostRuntimesClient,
  type AgentsRuntimeBroker,
  type AgentsRuntimeResolveError as RuntimeResolveError,
} from '../api/runtime-adapter';

export type CreateAgentsWireControllerOptions = Readonly<{
  operations: AgentOperations;
  runtimes: AgentsRuntimeBroker;
  providerSettings: ProviderOverrideSettings;
  logger: Logger;
}>;

export function createAgentsWireController(options: CreateAgentsWireControllerOptions): Controller {
  const agentOperations = options.operations;
  const { providerSettings: settings, logger } = options;
  const envOf = (providerId: string) => readProviderEnv(settings, providerId);
  const warn = (what: string) => (error: unknown) =>
    logger.warn(`agents: ${what} after a settings change failed`, { error: errorKind(error) });
  // The settings of all agents are one stored record that each save reads and writes back, so saves
  // are stored one at a time, in call order. The host refreshes that follow are not part of this:
  // a stalled host must not keep the next save from being stored.
  const settingsStore = new KeyedMutex();
  // Queued, and each refresh reads Settings when it runs: an older one cannot land last.
  let mcpRefresh = Promise.resolve();
  const refreshMcpList = (client: HostRuntimesClient['agentConfig']) =>
    (mcpRefresh = mcpRefresh
      .then(async () => {
        await client.refreshMcpServers({ providerEnvs: await readMcpProviderEnvs(settings) });
      })
      .catch(warn('MCP list refresh')));
  return createController(agentsContract, {
    listMetadata: () => agentOperations.listMetadata(),
    list: ({ host }) =>
      withHostRuntime(options.runtimes, host, (runtime) =>
        agentOperations.list(sshConnectionIdOf(host), runtime.hostDependencies)
      ),
    get: ({ host, id }) =>
      withHostRuntime(options.runtimes, host, (runtime) =>
        agentOperations.get(id, sshConnectionIdOf(host), runtime.hostDependencies)
      ),
    listAgentInstallationStatus: ({ host }) =>
      withHostRuntime(options.runtimes, host, (runtime) =>
        agentOperations.listAgentInstallationStatus(
          sshConnectionIdOf(host),
          runtime.hostDependencies
        )
      ),
    install: {
      run: async ({ host, id, method, elevate }, context) => {
        const runtime = await options.runtimes.client(host);
        if (!runtime.success) return err(runtime.error);
        return await agentOperations.install(
          id as AgentProviderId,
          sshConnectionIdOf(host),
          method,
          elevate,
          runtime.data.hostDependencies,
          context
        );
      },
      toError: toAgentOperationError,
    },
    update: {
      run: async ({ host, id, method, elevate }, context) => {
        const runtime = await options.runtimes.client(host);
        if (!runtime.success) return err(runtime.error);
        return await agentOperations.update(
          id as AgentProviderId,
          sshConnectionIdOf(host),
          method,
          elevate,
          runtime.data.hostDependencies,
          context
        );
      },
      toError: toAgentOperationError,
    },
    uninstall: ({ host, id, method }) =>
      withHostRuntime(options.runtimes, host, () =>
        agentOperations.uninstall(id as AgentProviderId, sshConnectionIdOf(host), method)
      ),
    getSettings: ({ host, id }) =>
      withHostRuntime(options.runtimes, host, () => agentOperations.getSettings(id)),
    updateSettings: ({ host, id, config }) =>
      withHostRuntime(options.runtimes, host, async (runtime) => {
        const envChanged = await settingsStore.runExclusive('providerConfigs', async () => {
          const before = await envOf(id);
          await agentOperations.updateSettings(id, config);
          return agentEnvFingerprint(before) !== agentEnvFingerprint(await envOf(id));
        });
        if (!envChanged) return;
        // Invalidate only: saving must never run the agent CLI (half-typed values, its own files).
        await runtime.agentConfig
          .invalidateAuthStatus({ providerId: id })
          .catch(warn('auth invalidation'));
        await refreshMcpList(runtime.agentConfig);
      }),
    setUsedInstallation: ({ host, id, selection }) =>
      withHostResult(options.runtimes, host, (runtime) =>
        agentOperations.setUsedInstallation(
          id as DependencyId,
          sshConnectionIdOf(host),
          selection,
          runtime.hostDependencies
        )
      ),
    resolveInstallation: ({ host, id, selection }) =>
      withHostResult(options.runtimes, host, (runtime) =>
        agentOperations.resolveInstallation(
          id as DependencyId,
          selection,
          sshConnectionIdOf(host),
          runtime.hostDependencies
        )
      ),
    refreshLatestVersion: ({ host, id }) =>
      withHostRuntime(options.runtimes, host, () =>
        agentOperations.refreshLatestVersion(id as DependencyId, sshConnectionIdOf(host))
      ),
    probeAll: ({ host }) =>
      withHostRuntime(options.runtimes, host, (runtime) =>
        agentOperations.probeAll(sshConnectionIdOf(host), runtime.hostDependencies)
      ),

    auth: createAuthModelProvider(options.runtimes),
    hooksStatus: ({ host, providerId }, meta) =>
      withHostRuntime(options.runtimes, host, async (runtime) =>
        runtime.agentConfig.hooksStatus(
          { providerId, env: await envOf(providerId) },
          callOptions(meta)
        )
      ),
    startLogin: ({ host, providerId, methodId, cols, rows }, meta) =>
      withAgentConfigResult(options.runtimes, host, async (client) =>
        client.startLogin(
          { providerId, methodId, cols, rows, env: await envOf(providerId) },
          callOptions(meta)
        )
      ),
    cancelLogin: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.cancelLogin(withoutHost(input), callOptions(meta))
      ),
    sendLoginInput: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.sendLoginInput(withoutHost(input), callOptions(meta))
      ),
    resizeLogin: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.resizeLogin(withoutHost(input), callOptions(meta))
      ),
    markUrlHandled: (input, meta) =>
      withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.markUrlHandled(withoutHost(input), callOptions(meta))
      ),
    refreshAuthStatus: ({ host, providerId }, meta) =>
      withAgentConfigResult(options.runtimes, host, async (client) =>
        client.refreshAuthStatus({ providerId, env: await envOf(providerId) }, callOptions(meta))
      ),
    loginOutput: async ({ host, providerId }) =>
      resolveRuntimeSource(options.runtimes, host, (runtime) =>
        runtime.agentConfig.loginOutput.handle({ providerId }).asLiveSource()
      ),
  });
}

function createAuthModelProvider(
  runtimes: AgentsRuntimeBroker
): LiveModelProvider<typeof agentsContract.auth> {
  return forwardLiveModel(agentsContract.auth, (key, name) =>
    resolveRuntimeSource(runtimes, key.host, (runtime) =>
      runtime.agentConfig.agents.state(undefined, name).asLiveSource()
    )
  );
}

async function withHostRuntime<T>(
  runtimes: AgentsRuntimeBroker,
  host: HostRef,
  work: (client: HostRuntimesClient) => Promise<T> | T
): Promise<Result<T, RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return ok(await work(runtime.data));
}

async function withHostResult<T, E>(
  runtimes: AgentsRuntimeBroker,
  host: HostRef,
  work: (client: HostRuntimesClient) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return work(runtime.data);
}

async function withAgentConfigResult<T, E>(
  runtimes: AgentsRuntimeBroker,
  host: HostRef,
  work: (client: HostRuntimesClient['agentConfig']) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return await work(runtime.data.agentConfig);
}

async function resolveRuntimeSource(
  runtimes: AgentsRuntimeBroker,
  host: HostRef,
  source: (client: HostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) throwAgentsRuntimeResolveError(runtime.error);
  return source(runtime.data);
}

function withoutHost<T extends { host: HostRef }>(input: T): Omit<T, 'host'> {
  const { host: _, ...rest } = input;
  return rest;
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}

/** The error's code or class name only: messages may carry paths or values. */
function errorKind(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown';
}

function toAgentOperationError(error: unknown) {
  return {
    type: 'command-failed' as const,
    message: error instanceof Error ? error.message : String(error),
    output: '',
  };
}
