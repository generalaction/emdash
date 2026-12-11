import type { HostRef } from '@emdash/core/primitives/host/api';
import type { SessionMcpServerRegistration } from '@emdash/core/primitives/mcp/api';

export const EMDASH_MCP_SERVER_NAME = 'emdash';
export const EMDASH_MCP_HTTP_PATH = '/mcp';

export type McpSessionScope = Readonly<{
  hostRef: HostRef;
  projectId: string;
  taskId: string;
  conversationId: string;
  providerId: string;
  workspaceId?: string;
  workspacePath?: string;
  /** Autonomous orchestration depth of the current turn (0 for human-initiated turns). */
  depth?: number;
}>;

export type McpRequestContext = Readonly<{
  sourceHostRef: HostRef;
  signal?: AbortSignal;
}>;

export interface EmdashMcpServerHandle {
  /** Current loopback endpoint URL if the local HTTP server is running. */
  readonly url: string | null;
  /** Ensures the local loopback HTTP server is listening and returns its `/mcp` URL. */
  ensureStarted(): Promise<string>;
  /**
   * Builds an ephemeral MCP registration for an ACP conversation when the built-in Emdash
   * MCP server is enabled and supported for the conversation's host. Returns `null` when
   * disabled or when no transport URL is available for that host.
   */
  resolveSessionMcpServer(scope: McpSessionScope): Promise<SessionMcpServerRegistration | null>;
  /** Refreshes idle expiry for credentials belonging to a live conversation. */
  touchConversation(conversationId: string): void;
  /** Revokes all credentials associated with a conversation (on terminate/delete/fresh restart). */
  revokeConversation(conversationId: string): void;
  /**
   * Transport-agnostic Streamable HTTP MCP handler shared by the local loopback server and
   * remote workspace-server MCP relays.
   */
  handleMcpRequest(request: Request, context: McpRequestContext): Promise<Response>;
  /** Stops the loopback HTTP server and revokes all active session credentials. */
  dispose(): Promise<void>;
}
