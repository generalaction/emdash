import { mcpServerSchema } from '@emdash/core/primitives/mcp/api';
import { hostRefSchema } from '@emdash/core/primitives/host/api';
import {
  agentConfigMcpErrorSchema,
  mcpServerListSchema,
} from '@emdash/core/runtimes/agent-config/api';
import { runtimeResolveErrorSchema } from '@emdash/core/services/runtime-broker/api';
import { defineContract, fallible, liveModel, liveState } from '@emdash/wire/rpc';
import { z } from 'zod';

const hostInputSchema = z.object({ host: hostRefSchema });
const providerInputSchema = hostInputSchema.extend({ providerId: z.string() });
const mcpErrorSchema = z.union([agentConfigMcpErrorSchema, runtimeResolveErrorSchema]);

export const mcpDomain = 'mcp' as const;

export const mcpContract = defineContract({
  servers: liveModel({
    key: hostInputSchema,
    states: {
      list: liveState({ data: mcpServerListSchema }),
    },
  }),
  // No env fields: main reads them from Settings; zod strips any the renderer sends.
  saveServer: fallible({
    input: hostInputSchema.extend({ server: mcpServerSchema }),
    data: z.void(),
    error: mcpErrorSchema,
  }),
  removeServer: fallible({
    input: hostInputSchema.extend({ name: z.string() }),
    data: z.void(),
    error: mcpErrorSchema,
  }),
  removeForAgent: fallible({
    // `expectedConfigRoot` (from listForAgent) can only make the host refuse, never pick a root.
    input: providerInputSchema.extend({
      name: z.string(),
      expectedConfigRoot: z.string().optional(),
    }),
    data: z.void(),
    error: mcpErrorSchema,
  }),
  listForAgent: fallible({
    input: providerInputSchema,
    data: z.object({ servers: mcpServerListSchema, configRoot: z.string().optional() }),
    error: mcpErrorSchema,
  }),
});

export type McpContract = typeof mcpContract;
