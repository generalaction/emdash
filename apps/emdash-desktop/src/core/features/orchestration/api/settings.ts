import { z } from 'zod';

export const MAX_ORCHESTRATION_DEPTH = 5;

export const emdashMcpSettingsSchema = z.object({
  /** Enables the built-in local Emdash MCP server and per-session ACP injection. */
  enabled: z.boolean(),
  /** Allows agents to inspect or start conversations in projects other than their own. */
  allowCrossProject: z.boolean(),
  /** Maximum autonomous agent-to-agent nesting depth (human turns reset depth to 0). */
  maxDepth: z.number().int().min(0).max(MAX_ORCHESTRATION_DEPTH),
});

export type EmdashMcpSettings = z.infer<typeof emdashMcpSettingsSchema>;

export const DEFAULT_EMDASH_MCP_SETTINGS: EmdashMcpSettings = {
  enabled: true,
  allowCrossProject: false,
  maxDepth: 1,
};
