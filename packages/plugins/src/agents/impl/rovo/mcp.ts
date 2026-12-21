import type { McpServerRegistration } from '@emdash/core/services/agent-plugins/api/plugins';
import { createMcpAdapter } from '@emdash/core/services/agent-plugins/api/plugins/helpers';

/** Fields Emdash writes. Anything else on a saved server, such as `enable_instructions`, is kept. */
const MANAGED_KEYS = [
  'transport',
  'type',
  'command',
  'args',
  'env',
  'cwd',
  'url',
  'headers',
  'timeout',
  'oauth',
  'enabled',
];

/**
 * Rovo CLI reads MCP servers from `~/.rovo/mcp.json` (the file `rovo mcp` opens), under
 * `mcpServers`, and each server names its `transport`: `stdio`, `http` or `sse`.
 *
 * Emdash has no SSE transport: an SSE server is listed as HTTP and keeps `transport: 'sse'` when
 * it is saved again.
 */
export function rovoMcpAdapter(configPath = '.rovo/mcp.json') {
  return createMcpAdapter({
    configPath,
    format: 'json',
    serversKey: 'mcpServers',
    toNative(server, current) {
      const { name: _name, transport: _transport, type, ...fields } = server;
      const preserved = current ? structuredClone(current) : {};
      for (const key of MANAGED_KEYS) delete preserved[key];

      const isUrl =
        server.transport === 'http' ||
        type === 'http' ||
        (typeof server.url === 'string' && typeof server.command !== 'string');
      const transport = !isUrl ? 'stdio' : current?.transport === 'sse' ? 'sse' : 'http';
      return { ...preserved, ...fields, transport };
    },
    fromNative(name, raw) {
      return { name, ...raw } as McpServerRegistration;
    },
  });
}
