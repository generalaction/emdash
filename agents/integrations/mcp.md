# MCP

## Main Files

- `src/main/core/mcp/services/McpService.ts`
- `src/main/core/mcp/utils/` — adapters, catalog, config IO, config paths, conversion
- `src/main/core/mcp/controller.ts`
- `src/core/primitives/mcp/api/`
- `src/core/features/mcp/browser/` (`mcp-view.tsx`, `components/`)

## Current Behavior

- MCP server configs are read, adapted, merged, and written across supported agent ecosystems
- provider-specific config formats are handled through adapters in `src/main/core/mcp/utils/`
- The shared MCP adapter expects an object for the config root and the server map. It skips
  malformed maps when listing servers and refuses to overwrite them on save.
- the renderer MCP UI manages installed servers and catalog entries
- Removing a server across providers stops on the first error. Earlier removals remain in
  effect. The manager attempts to refresh the installed list before returning the original
  error, so the list can reflect which providers still have the server.
- ACP chats send each new or loaded session the provider's synced servers as `mcpServers`, except
  when the provider's MCP capability sets `agentLoadsConfig`. Such an agent loads its own config
  file and applies its own server review and disable rules, so its sessions get
  `mcpServers: []` and the chat's MCP list stays empty. Rovo Dev sets it.
- Chat's MCP list reports configured servers, not inferred connection health. Codex's recognized
  synthetic startup failures are translated by its ACP enrichment hook and displayed on the
  composer MCP trigger/popover instead of opening a transcript turn. Startup errors are scoped to
  the current Session activation and are not retained as configuration. Other provider diagnostics
  and ordinary failed MCP tool invocations remain unchanged; there is no health polling.

## Rules

- do not assume all providers support the same MCP transport types
- keep canonical MCP data in shared types and adapt at the edges
- if you add provider-specific MCP behavior, update both service and UI compatibility handling
