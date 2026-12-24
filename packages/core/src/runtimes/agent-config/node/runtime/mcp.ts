import { err, ok, type Result } from '@emdash/shared';
import {
  mcpServerFieldCount,
  mcpServerToRegistration,
  registrationToMcpServer,
  type McpServer,
} from '#primitives/mcp/api';
import type { AgentConfigMcpError } from '#runtimes/agent-config/api';
import type { AgentConfigMcpModel } from '#runtimes/agent-config/node/state/live-models';
import { publishLiveModelState } from '#runtimes/agent-config/node/state/live-models';
import type { AgentEnv } from '#services/agent-plugins/api/plugins';
import type { AgentConfigRuntimeDeps } from './types';

/** Provider id → env, resolved per call by the desktop main process. */
export type ProviderEnvs = Record<string, AgentEnv>;

export class AgentMcpConfigManager {
  private writeLock = Promise.resolve();
  private list: McpServer[] = [];

  constructor(
    private readonly deps: AgentConfigRuntimeDeps,
    private readonly model: AgentConfigMcpModel
  ) {}

  async initialize(): Promise<void> {
    await this.refresh();
  }

  refresh(providerEnvs?: ProviderEnvs): Promise<McpServer[]> {
    return this.withWriteLock(() => this.readAndPublish(providerEnvs));
  }

  private async readAndPublish(providerEnvs?: ProviderEnvs): Promise<McpServer[]> {
    const installed = await this.readAll(providerEnvs);
    this.publish(installed);
    return installed;
  }

  async saveServer(
    server: McpServer,
    providerEnvs?: ProviderEnvs
  ): Promise<Result<void, AgentConfigMcpError>> {
    if (!server.name || !/^[\w\-._]+$/.test(server.name)) {
      return err({ type: 'invalid-state', message: `Invalid server name: "${server.name}"` });
    }
    for (const providerId of server.providers) {
      if (!this.deps.agentHost.get(providerId))
        return err({ type: 'unknown-provider', providerId });
    }
    try {
      return await this.withWriteLock(async () => {
        const selectedProviders = new Set(server.providers);
        for (const provider of this.getMcpProviders()) {
          const agentId = provider.metadata.id;
          const env = providerEnvs?.[agentId];
          const read = await this.deps.agentHost.readMcpServers(agentId, env);
          let regs = read.success ? read.data : [];
          const idx = regs.findIndex((reg) => reg.name === server.name);
          if (selectedProviders.has(agentId)) {
            const next = mcpServerToRegistration(server);
            if (idx >= 0) regs[idx] = next;
            else regs = [...regs, next];
          } else if (idx >= 0) {
            regs.splice(idx, 1);
          } else {
            // Nothing changes for this provider: leave its file as it is.
            continue;
          }
          const write = await this.deps.agentHost.writeMcpServers(agentId, regs, env);
          if (!write.success) throw new Error(agentHostErrorMessage(write.error));
        }
        await this.readAndPublish(providerEnvs);
        return ok();
      });
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async removeServer(
    name: string,
    providerEnvs?: ProviderEnvs
  ): Promise<Result<void, AgentConfigMcpError>> {
    try {
      return await this.withWriteLock(async () => {
        try {
          for (const provider of this.getMcpProviders()) {
            const agentId = provider.metadata.id;
            const env = providerEnvs?.[agentId];
            const result = await this.deps.agentHost.removeMcpServer(agentId, name, env);
            if (!result.success) throw new Error(agentHostErrorMessage(result.error));
          }
        } catch (error) {
          // Earlier providers may already have removed the server. Refresh before releasing
          // the write lock, but keep the original error if the config is still unreadable.
          await this.readAndPublish(providerEnvs).catch(() => {
            this.deps.logger.warn('Failed to refresh MCP servers after a removal error');
          });
          throw error;
        }
        await this.readAndPublish(providerEnvs);
        return ok();
      });
    } catch (error) {
      return err(toIoError(error));
    }
  }

  /** `expectedConfigRoot` is only compared with the env's root: a mismatch refuses, never redirects. */
  async removeServerForAgent(
    providerId: string,
    name: string,
    providerEnvs?: ProviderEnvs,
    expectedConfigRoot?: string
  ): Promise<Result<void, AgentConfigMcpError>> {
    const env = providerEnvs?.[providerId];
    const provider = this.deps.agentHost.get(providerId);
    if (!provider) return err({ type: 'unknown-provider', providerId });
    if (provider.capabilities.mcp.kind !== 'supported' || !provider.behavior.mcp) {
      return err({
        type: 'invalid-state',
        message: `Provider '${providerId}' does not support MCP`,
      });
    }

    try {
      return await this.withWriteLock(async () => {
        if (expectedConfigRoot !== undefined) {
          const root = await this.deps.agentHost.mcpConfigRoot(providerId, env);
          if (!root.success) throw new Error(agentHostErrorMessage(root.error));
          if (root.data !== expectedConfigRoot) {
            const message =
              'The MCP configuration changed since it was listed. Reload and try again.';
            return err({ type: 'invalid-state', message });
          }
        }
        const result = await this.deps.agentHost.removeMcpServer(providerId, name, env);
        if (!result.success) throw new Error(agentHostErrorMessage(result.error));
        await this.readAndPublish(providerEnvs);
        return ok();
      });
    } catch (error) {
      return err(toIoError(error));
    }
  }

  async listForAgent(
    providerId: string,
    env?: AgentEnv
  ): Promise<Result<{ servers: McpServer[]; configRoot?: string }, AgentConfigMcpError>> {
    const provider = this.deps.agentHost.get(providerId);
    if (!provider) return err({ type: 'unknown-provider', providerId });
    if (provider.capabilities.mcp.kind !== 'supported' || !provider.behavior.mcp) {
      return ok({ servers: [] });
    }
    try {
      const root = await this.deps.agentHost.mcpConfigRoot(providerId, env);
      const result = await this.deps.agentHost.readMcpServers(providerId, env);
      if (!result.success) return err(toIoError(agentHostErrorMessage(result.error)));
      if (!root.success) return err(toIoError(agentHostErrorMessage(root.error)));
      const servers = result.data.map((reg) => registrationToMcpServer(reg, [providerId]));
      return ok({ servers, configRoot: root.data });
    } catch (error) {
      return err(toIoError(error));
    }
  }

  private async readAll(providerEnvs?: ProviderEnvs): Promise<McpServer[]> {
    const serversByName = new Map<string, { server: McpServer; providers: Set<string> }>();
    for (const provider of this.getMcpProviders()) {
      const agentId = provider.metadata.id;
      const result = await this.deps.agentHost.readMcpServers(agentId, providerEnvs?.[agentId]);
      if (!result.success) {
        this.deps.logger.warn(`Failed to read MCP config for ${agentId}:`, {
          error: agentHostErrorMessage(result.error),
        });
        continue;
      }
      for (const reg of result.data) {
        const server = registrationToMcpServer(reg, [agentId]);
        const existing = serversByName.get(reg.name);
        if (existing) {
          existing.providers.add(agentId);
          if (mcpServerFieldCount(server) > mcpServerFieldCount(existing.server)) {
            existing.server = server;
          }
        } else {
          serversByName.set(reg.name, { server, providers: new Set([agentId]) });
        }
      }
    }

    const installed: McpServer[] = [];
    for (const { server, providers } of serversByName.values()) {
      installed.push({ ...server, providers: Array.from(providers) });
    }
    return installed;
  }

  private getMcpProviders() {
    return this.deps.agentHost
      .getAll()
      .filter(
        (provider) => provider.capabilities.mcp.kind === 'supported' && provider.behavior.mcp
      );
  }

  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLock;
    let release: () => void;
    this.writeLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release!();
    }
  }

  private publish(list: McpServer[]): void {
    const previous = this.list;
    this.list = list;
    publishLiveModelState(this.model.states.list, list, previous);
  }
}

function toIoError(error: unknown): AgentConfigMcpError {
  return { type: 'io', message: error instanceof Error ? error.message : String(error) };
}

function agentHostErrorMessage(error: { type: string; message?: string }): string {
  return error.message ?? error.type;
}
