import http from 'node:http';
import { isLocalHostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import type { SessionMcpServerRegistration } from '@emdash/core/primitives/mcp/api';
import type { HostDependencySnapshot } from '@emdash/core/services/host-dependencies/node';
import type { Logger } from '@emdash/shared/logger';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { and, eq, isNull } from 'drizzle-orm';
import { conversationRegistryTable } from '@core/features/conversations/api/node/registry';
import type { AppDb } from '@core/services/app-db/node/db';
import { projects, tasks } from '@core/services/app-db/node/schema';
import type { HostAvailabilityState } from '@core/services/hosts/api/availability';
import {
  EMDASH_MCP_HTTP_PATH,
  EMDASH_MCP_SERVER_NAME,
  type EmdashMcpServerHandle,
  type McpRequestContext,
  type McpSessionScope,
} from '../../api/node/mcp-server';
import type { EmdashMcpSettings } from '../../api/settings';
import { McpSessionRegistry } from './session-registry';
import { registerCapabilitiesTool } from './tools/capabilities';

const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
const ALLOWED_METHODS = new Set(['POST', 'DELETE']);

export type EmdashMcpServerDeps = Readonly<{
  db: AppDb;
  logger: Logger;
  appVersion: string;
  getSettings: () => Promise<EmdashMcpSettings>;
  getHostAvailability?: (host: HostRef) => HostAvailabilityState;
  getDependencySnapshot?: (host: HostRef) => Promise<HostDependencySnapshot | undefined>;
  registry?: McpSessionRegistry;
}>;

/**
 * Built-in Emdash MCP server hosted in the Electron main process.
 *
 * Exposes a loopback-only Streamable HTTP endpoint (`http://127.0.0.1:<port>/mcp`) backed by an
 * HTTP-agnostic `handleMcpRequest()` entrypoint so remote workspace-server relays can route
 * requests through the exact same auth, host-pinning, and tool execution pipeline.
 */
export class EmdashMcpServer implements EmdashMcpServerHandle {
  private readonly registry: McpSessionRegistry;
  private server: http.Server | null = null;
  private port = 0;
  private starting: Promise<string> | null = null;
  private disposed = false;

  constructor(private readonly deps: EmdashMcpServerDeps) {
    this.registry = deps.registry ?? new McpSessionRegistry();
  }

  get url(): string | null {
    return this.server && this.port > 0
      ? `http://127.0.0.1:${this.port}${EMDASH_MCP_HTTP_PATH}`
      : null;
  }

  async ensureStarted(): Promise<string> {
    if (this.disposed) {
      throw new Error('EmdashMcpServer has been disposed');
    }
    const existing = this.url;
    if (existing) return existing;
    if (this.starting) return this.starting;

    const server = http.createServer((req, res) => {
      void this.handleNodeHttpRequest(req, res);
    });
    this.server = server;

    this.starting = new Promise<string>((resolve, reject) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        this.port = addr && typeof addr === 'object' ? addr.port : 0;
        const endpoint = `http://127.0.0.1:${this.port}${EMDASH_MCP_HTTP_PATH}`;
        this.deps.logger.info('EmdashMcpServer: listening', { port: this.port });
        resolve(endpoint);
      });
      server.on('error', (error) => {
        this.deps.logger.error('EmdashMcpServer: failed to listen', { error: String(error) });
        if (this.server === server) {
          this.server = null;
          this.port = 0;
        }
        reject(error);
      });
    }).finally(() => {
      this.starting = null;
    });

    return this.starting;
  }

  async resolveSessionMcpServer(
    scope: McpSessionScope
  ): Promise<SessionMcpServerRegistration | null> {
    if (this.disposed) return null;
    const settings = await this.deps.getSettings();
    if (!settings.enabled) return null;
    // PR 1 binds local ACP sessions to the loopback HTTP server. Remote workspace-server
    // relay URLs are wired in EMD-27.
    if (!isLocalHostRef(scope.hostRef)) return null;

    const endpoint = await this.ensureStarted();
    const issued = this.registry.issue(scope);
    return {
      name: EMDASH_MCP_SERVER_NAME,
      transport: 'http',
      type: 'http',
      url: endpoint,
      headers: {
        Authorization: `Bearer ${issued.token}`,
      },
      enabled: true,
    };
  }

  touchConversation(conversationId: string): void {
    this.registry.touchConversation(conversationId);
  }

  revokeConversation(conversationId: string): void {
    this.registry.revokeByConversation(conversationId);
  }

  async handleMcpRequest(request: Request, context: McpRequestContext): Promise<Response> {
    const pathname = parsePathname(request.url);
    if (pathname !== EMDASH_MCP_HTTP_PATH) {
      return jsonErrorResponse(404, -32000, 'Not Found');
    }

    // Reject browser-originated requests before touching auth to mitigate DNS rebinding / CSRF.
    if (request.headers.has('origin')) {
      return jsonErrorResponse(403, -32000, 'Origin header is not allowed');
    }

    const method = request.method.toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      return jsonErrorResponse(405, -32000, 'Method Not Allowed', {
        Allow: 'POST, DELETE',
      });
    }

    const settings = await this.deps.getSettings();
    if (!settings.enabled) {
      return jsonErrorResponse(503, -32000, 'Emdash MCP server is disabled');
    }

    const bearer = parseBearerToken(request.headers.get('authorization'));
    if (!bearer) {
      return unauthorizedResponse('Missing bearer token');
    }

    const resolved = this.registry.resolve(bearer, context.sourceHostRef);
    if (!resolved.ok) {
      return unauthorizedResponse(
        resolved.reason === 'expired'
          ? 'Session credential expired'
          : resolved.reason === 'host_mismatch'
            ? 'Session credential host mismatch'
            : 'Invalid session credential'
      );
    }

    const live = await this.isConversationLive(resolved.entry.scope);
    if (!live) {
      this.registry.revokeByConversation(resolved.entry.scope.conversationId);
      return unauthorizedResponse('Conversation is no longer active');
    }

    const normalizedRequest = await normalizeAcceptHeader(request);
    const mcpServer = new McpServer(
      {
        name: EMDASH_MCP_SERVER_NAME,
        version: this.deps.appVersion,
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );
    registerCapabilitiesTool(mcpServer, resolved.entry.scope, {
      db: this.deps.db,
      getSettings: this.deps.getSettings,
      getHostAvailability: this.deps.getHostAvailability,
      getDependencySnapshot: this.deps.getDependencySnapshot,
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    });

    await mcpServer.connect(transport);
    try {
      return await transport.handleRequest(normalizedRequest);
    } finally {
      await Promise.allSettled([transport.close(), mcpServer.close()]);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.registry.revokeAll();
    const server = this.server;
    this.server = null;
    this.port = 0;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async isConversationLive(scope: McpSessionScope): Promise<boolean> {
    const [row] = await this.deps.db
      .select({
        conversationId: conversationRegistryTable.id,
      })
      .from(conversationRegistryTable)
      .innerJoin(
        tasks,
        and(
          eq(tasks.id, conversationRegistryTable.taskId),
          eq(tasks.projectId, conversationRegistryTable.projectId),
          isNull(tasks.deletedAt),
          isNull(tasks.archivedAt)
        )
      )
      .innerJoin(projects, and(eq(projects.id, tasks.projectId), isNull(projects.deletedAt)))
      .where(
        and(
          eq(conversationRegistryTable.id, scope.conversationId),
          eq(conversationRegistryTable.projectId, scope.projectId),
          eq(conversationRegistryTable.taskId, scope.taskId),
          isNull(conversationRegistryTable.deletionTombstone),
          isNull(conversationRegistryTable.untrackedAt)
        )
      )
      .limit(1);

    return row !== undefined;
  }

  private async handleNodeHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const abortController = new AbortController();
    const onAborted = () => abortController.abort();
    req.once('aborted', onAborted);

    try {
      const bodyResult = await readRequestBody(req, MAX_REQUEST_BODY_BYTES);
      if (!bodyResult.ok) {
        sendNodeJsonResponse(res, 413, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Request body exceeds maximum size' },
          id: null,
        });
        return;
      }

      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else {
          headers.set(key, value);
        }
      }

      const method = (req.method ?? 'GET').toUpperCase();
      const requestUrl = `http://127.0.0.1:${this.port}${req.url ?? '/'}`;
      const webRequest = new Request(requestUrl, {
        method,
        headers,
        body:
          method === 'GET' || method === 'HEAD' || bodyResult.body.length === 0
            ? undefined
            : new Uint8Array(bodyResult.body),
        signal: abortController.signal,
      });

      const webResponse = await this.handleMcpRequest(webRequest, {
        sourceHostRef: LOCAL_HOST_REF,
        signal: abortController.signal,
      });

      const responseHeaders: Record<string, string> = {};
      webResponse.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });
      const responseBuffer = Buffer.from(await webResponse.arrayBuffer());
      if (!res.writableEnded) {
        res.writeHead(webResponse.status, responseHeaders);
        res.end(responseBuffer);
      }
    } catch (error) {
      // Never log Authorization headers or request bodies.
      this.deps.logger.warn('EmdashMcpServer: unhandled HTTP request error', {
        method: req.method,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.writableEnded) {
        sendNodeJsonResponse(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    } finally {
      req.off('aborted', onAborted);
    }
  }
}

function parsePathname(rawUrl: string): string {
  try {
    return new URL(rawUrl, 'http://127.0.0.1').pathname;
  } catch {
    return rawUrl;
  }
}

function parseBearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

async function normalizeAcceptHeader(request: Request): Promise<Request> {
  if (request.method.toUpperCase() !== 'POST') return request;
  const accept = request.headers.get('accept');
  if (accept?.includes('application/json') && accept.includes('text/event-stream')) {
    return request;
  }
  const headers = new Headers(request.headers);
  const nextAccept = accept
    ? accept.includes('application/json')
      ? `${accept}, text/event-stream`
      : accept.includes('*/*')
        ? 'application/json, text/event-stream'
        : accept
    : 'application/json, text/event-stream';
  headers.set('accept', nextAccept);
  const body = await request.arrayBuffer();
  return new Request(request.url, {
    method: request.method,
    headers,
    body: body.byteLength > 0 ? new Uint8Array(body) : undefined,
    signal: request.signal,
  });
}

function unauthorizedResponse(message: string): Response {
  return jsonErrorResponse(401, -32000, message, {
    'WWW-Authenticate': 'Bearer',
  });
}

function jsonErrorResponse(
  status: number,
  code: number,
  message: string,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code, message },
      id: null,
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        ...extraHeaders,
      },
    }
  );
}

function sendNodeJsonResponse(
  res: http.ServerResponse,
  status: number,
  payload: Record<string, unknown>
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function readRequestBody(
  req: http.IncomingMessage,
  maxBytes: number
): Promise<{ ok: true; body: Buffer } | { ok: false }> {
  return new Promise((resolve, reject) => {
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.resume();
      resolve({ ok: false });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;

    req.on('data', (chunk: Buffer) => {
      if (exceeded) return;
      total += chunk.length;
      if (total > maxBytes) {
        exceeded = true;
        resolve({ ok: false });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!exceeded) resolve({ ok: true, body: Buffer.concat(chunks) });
    });
    req.on('error', (error) => {
      if (!exceeded) reject(error);
    });
  });
}
