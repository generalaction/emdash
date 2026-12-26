import {
  defineContract,
  fallible,
  liveLog,
  liveModel,
  liveState,
  procedure,
} from '@emdash/wire/rpc';
import { z } from 'zod';
import { mcpServerSchema } from '#primitives/mcp/api';
import {
  createSkillInputSchema,
  skillFolderNameSchema,
  skillInstallPayloadSchema,
} from '#primitives/skills/api';
import { agentAuthStatusSchema } from '#services/agent-plugins/api/plugins/capabilities/auth';
import {
  agentConfigAuthErrorSchema,
  agentConfigListSchema,
  agentConfigMcpErrorSchema,
  agentConfigSkillsErrorSchema,
  installedSkillsSchema,
  hooksStatusSchema,
  markUrlHandledCommandSchema,
  mcpServerListSchema,
  providerCommandSchema,
  providerEnvCommandSchema,
  providerEnvsSchema,
  agentEnvSchema,
  resizeLoginCommandSchema,
  sendLoginInputCommandSchema,
  startLoginCommandSchema,
} from './schemas';

export const agentConfigContract = defineContract({
  agents: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: agentConfigListSchema }),
    },
  }),
  hooksStatus: procedure({
    input: providerEnvCommandSchema,
    output: hooksStatusSchema,
  }),

  startLogin: fallible({
    input: startLoginCommandSchema.extend({ env: agentEnvSchema.optional() }),
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  cancelLogin: fallible({
    input: providerCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  sendLoginInput: fallible({
    input: sendLoginInputCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  resizeLogin: fallible({
    input: resizeLoginCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  markUrlHandled: fallible({
    input: markUrlHandledCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  refreshAuthStatus: fallible({
    input: providerEnvCommandSchema,
    data: agentAuthStatusSchema,
    error: agentConfigAuthErrorSchema,
  }),
  /** Drops the cached auth status and publishes `unknown`, without probing (protocol 13.3). */
  invalidateAuthStatus: fallible({
    input: providerCommandSchema,
    data: z.void(),
    error: agentConfigAuthErrorSchema,
  }),
  loginOutput: liveLog({ key: providerCommandSchema }),

  mcpServers: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: mcpServerListSchema }),
    },
  }),
  /** Re-reads every provider's MCP config under `providerEnvs` and republishes `mcpServers`. */
  refreshMcpServers: procedure({
    input: z.object({ providerEnvs: providerEnvsSchema.optional() }),
    output: z.void(),
  }),
  saveMcpServer: fallible({
    input: z.object({ server: mcpServerSchema, providerEnvs: providerEnvsSchema.optional() }),
    data: z.void(),
    error: agentConfigMcpErrorSchema,
  }),
  removeMcpServer: fallible({
    input: z.object({ name: z.string(), providerEnvs: providerEnvsSchema.optional() }),
    data: z.void(),
    error: agentConfigMcpErrorSchema,
  }),
  removeMcpForAgent: fallible({
    input: providerCommandSchema.extend({
      name: z.string(),
      providerEnvs: providerEnvsSchema.optional(),
      expectedConfigRoot: z.string().optional(),
    }),
    data: z.void(),
    error: agentConfigMcpErrorSchema,
  }),
  listMcpForAgent: fallible({
    input: providerEnvCommandSchema,
    data: z.object({ servers: mcpServerListSchema, configRoot: z.string().optional() }),
    error: agentConfigMcpErrorSchema,
  }),

  skills: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: installedSkillsSchema }),
    },
  }),
  installSkill: fallible({
    input: z.object({ skill: skillInstallPayloadSchema }),
    data: z.object({ skills: installedSkillsSchema }),
    error: agentConfigSkillsErrorSchema,
  }),
  removeSkill: fallible({
    input: z.object({ name: skillFolderNameSchema }),
    data: z.object({ skills: installedSkillsSchema, notice: z.string().optional() }),
    error: agentConfigSkillsErrorSchema,
  }),
  createSkill: fallible({
    input: createSkillInputSchema,
    data: z.object({ skills: installedSkillsSchema }),
    error: agentConfigSkillsErrorSchema,
  }),
});

export type AgentConfigContract = typeof agentConfigContract;
