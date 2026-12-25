import { ok } from '@emdash/shared';
import type { ContractImpl } from '@emdash/wire/rpc';
import type {
  agentConfigContract,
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
    cancelLogin(input) {
      return runtime.cancelLogin(input.providerId);
    },
    sendLoginInput(input) {
      return runtime.sendLoginInput(input.providerId, input.data);
    },
    resizeLogin(input) {
      return runtime.resizeLogin(input.providerId, input.cols, input.rows);
    },
    markUrlHandled(input) {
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
    async installSkill(input) {
      const installed = await runtime.installSkill(input);
      return installed.success ? ok({ skills: installed.data }) : installed;
    },
    async removeSkill(input) {
      return runtime.removeSkill(input.name);
    },
    async createSkill(input) {
      const created = await runtime.createSkill(input);
      return created.success ? ok({ skills: created.data }) : created;
    },
  } satisfies ContractImpl<typeof agentConfigContract>;
}
