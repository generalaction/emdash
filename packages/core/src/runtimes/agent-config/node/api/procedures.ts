import { ok, type Result } from '@emdash/shared';
import type { ContractImpl } from '@emdash/wire/rpc';
import type { CatalogSkill } from '#primitives/skills/api';
import type {
  agentConfigContract,
  AgentConfigAuthError,
  AgentConfigSkillsError,
} from '#runtimes/agent-config/api';
import type { AgentConfigRuntime } from '#runtimes/agent-config/node/runtime/runtime';

export function createAgentConfigProcedures(runtime: AgentConfigRuntime) {
  return {
    hooksStatus: (input) => runtime.hooksStatus(input.providerId, input.env),
    startLogin(input) {
      const dimensions =
        input.cols !== undefined && input.rows !== undefined
          ? { cols: input.cols, rows: input.rows }
          : undefined;
      return runtime.startLogin(input.providerId, input.methodId, dimensions, input.env);
    },
    cancelLogin(input: { providerId: string }): Promise<Result<void, AgentConfigAuthError>> {
      return runtime.cancelLogin(input.providerId);
    },
    sendLoginInput(input: {
      providerId: string;
      data: string;
    }): Result<void, AgentConfigAuthError> {
      return runtime.sendLoginInput(input.providerId, input.data);
    },
    resizeLogin(input: {
      providerId: string;
      cols: number;
      rows: number;
    }): Result<void, AgentConfigAuthError> {
      return runtime.resizeLogin(input.providerId, input.cols, input.rows);
    },
    markUrlHandled(input: {
      providerId: string;
      urlId: string;
    }): Result<void, AgentConfigAuthError> {
      return runtime.markUrlHandled(input.providerId, input.urlId);
    },
    refreshAuthStatus: (input) => runtime.refreshAuthStatus(input.providerId, input.env),
    invalidateAuthStatus: async (input) => runtime.invalidateAuthStatus(input.providerId),
    async refreshMcpServers(input) {
      await runtime.mcp.refresh(input.providerEnvs);
    },
    saveMcpServer: (input) => runtime.saveMcpServer(input.server, input.providerEnvs),
    removeMcpServer: (input) => runtime.removeMcpServer(input.name, input.providerEnvs),
    removeMcpForAgent: ({ providerId, name, providerEnvs, expectedConfigRoot }) =>
      runtime.removeMcpForAgent(providerId, name, providerEnvs, expectedConfigRoot),
    listMcpForAgent: (input) => runtime.listMcpForAgent(input.providerId, input.env),
    async installSkill(
      input: Parameters<AgentConfigRuntime['installSkill']>[0]
    ): Promise<Result<{ skills: CatalogSkill[] }, AgentConfigSkillsError>> {
      const installed = await runtime.installSkill(input);
      return installed.success ? ok({ skills: installed.data }) : installed;
    },
    async removeSkill(input: {
      name: string;
    }): Promise<Result<{ skills: CatalogSkill[] }, AgentConfigSkillsError>> {
      const removed = await runtime.removeSkill(input.name);
      return removed.success ? ok({ skills: removed.data }) : removed;
    },
    async createSkill(
      input: Parameters<AgentConfigRuntime['createSkill']>[0]
    ): Promise<Result<{ skills: CatalogSkill[] }, AgentConfigSkillsError>> {
      const created = await runtime.createSkill(input);
      return created.success ? ok({ skills: created.data }) : created;
    },
  } satisfies ContractImpl<typeof agentConfigContract>;
}

export type AgentConfigProcedures = ReturnType<typeof createAgentConfigProcedures>;
