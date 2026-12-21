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
 * it is saved again. A save keeps the entry's key order, so the file changes only where a field
 * did.
 */
export function rovoMcpAdapter(configPath = '.rovo/mcp.json') {
  return createMcpAdapter({
    configPath,
    format: 'json',
    serversKey: 'mcpServers',
    toNative(server, current) {
      const { name: _name, transport: _transport, type, ...fields } = server;
      const isUrl =
        server.transport === 'http' ||
        type === 'http' ||
        (typeof server.url === 'string' && typeof server.command !== 'string');
      const transport = !isUrl ? 'stdio' : current?.transport === 'sse' ? 'sse' : 'http';
      const next: Record<string, unknown> = { ...fields, transport };
      if (!current) return next;

      const kept = Object.entries(structuredClone(current)).flatMap(([key, value]) => {
        if (Object.hasOwn(next, key)) return next[key] === undefined ? [] : [[key, next[key]]];
        return MANAGED_KEYS.includes(key) ? [] : [[key, value]];
      });
      const added = Object.entries(next).filter(([key]) => !Object.hasOwn(current, key));
      return Object.fromEntries([...kept, ...added]);
    },
    fromNative(name, raw) {
      return { name, ...raw } as McpServerRegistration;
    },
  });
}
