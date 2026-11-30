import type { EnrichHook } from '@emdash/core/runtimes/acp/api';

const STARTUP_ID_PREFIX = 'mcp_startup.';
const STARTUP_TITLE = /^mcp__(.+)__startup$/s;

/**
 * codex-acp represents startup diagnostics as synthetic failed tool calls titled
 * `mcp__<server>__startup`, with the id `mcp_startup.<encoded server>.<unique suffix>`.
 * The server comes from the title; the id must name the same server.
 */
export const enrichCodexUpdate: EnrichHook = (event, raw) => {
  if (
    event.kind !== 'tool_call' ||
    event.status !== 'failed' ||
    event.toolKind !== 'other' ||
    event.parentToolCallId !== null ||
    !event.toolCallId.startsWith(STARTUP_ID_PREFIX)
  )
    return event;

  const server = STARTUP_TITLE.exec(event.title)?.[1];
  if (!server) return event;
  const serverId = STARTUP_ID_PREFIX + encodeURIComponent(server);
  if (!event.toolCallId.startsWith(`${serverId}.`)) return event;
  const error =
    raw.sessionUpdate === 'tool_call'
      ? raw.content
          ?.flatMap((entry) =>
            entry.type === 'content' && entry.content.type === 'text' ? [entry.content.text] : []
          )
          .join('\n')
      : undefined;
  return {
    kind: 'mcp_startup_failure',
    server,
    error: error || 'MCP server failed to start.',
  };
};
