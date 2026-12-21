import { definePluginCapability } from '@emdash/shared/plugins';
import z from 'zod';
import type { McpServerRegistration } from '#primitives/mcp/api';
import type { PluginFs } from '#primitives/plugin-fs/api';
import type { ConfigRootContext } from '../helpers/config-root';

export type IMcpBehavior = {
  readServers(fs: PluginFs): Promise<McpServerRegistration[]>;
  writeServers(fs: PluginFs, servers: McpServerRegistration[]): Promise<void>;
  removeServer(fs: PluginFs, name: string): Promise<void>;
  /** Directory the config paths are relative to; omitted means the user's home directory. */
  resolveConfigRoot?(context: ConfigRootContext): string;
};

export type { McpServerRegistration } from '#primitives/mcp/api';

export const mcpCapability = definePluginCapability<IMcpBehavior>()(
  'mcp',
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('supported'),
      scope: z.enum(['global']),
      supportedTransports: z.array(z.enum(['stdio', 'http'])),
      /**
       * The agent loads the synced config file itself and applies its own review and disable
       * rules, so ACP sessions send it no `mcpServers`: a server sent there would skip them.
       */
      agentLoadsConfig: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal('none'),
    }),
  ]),
  { kind: 'none' }
);
