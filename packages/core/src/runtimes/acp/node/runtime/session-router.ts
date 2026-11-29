import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import type { Logger } from '@emdash/shared/logger';
import type { NormalizedEvent } from '#runtimes/acp/api';
import type { InboundRouter } from '#runtimes/acp/node/agent-ports/agent-client';
import type { AcpConnectionContext } from '#runtimes/acp/node/connection/source';

export interface SessionRouteTarget {
  onSessionUpdate(
    conversationId: string,
    connection: AcpConnectionContext,
    params: SessionNotification,
    event: NormalizedEvent
  ): void;
  onPermissionRequest(
    conversationId: string,
    connection: AcpConnectionContext,
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse>;
  onCreateTerminal(
    conversationId: string,
    connection: AcpConnectionContext,
    params: CreateTerminalRequest
  ): Promise<CreateTerminalResponse>;
}

/**
 * A child session announced by an ACP `subagent_update` on its parent session.
 * The child is bound to the connection (process owner) and parent that announced it.
 */
interface ChildSessionRoute {
  parentSessionId: string;
  conversationId: string;
  /** False once the parent reported the child `idle`; a later `running` sets it again. */
  active: boolean;
}

/**
 * Child-session updates that are folded into the parent conversation. They carry the
 * child's tool calls, which nest under the spawning tool call through
 * `parentToolCallId`, exactly as when the agent reports them on the parent session.
 * Everything else a child session sends (its messages, config, usage, commands)
 * belongs to the child and must not reach the parent's transcript or turn state.
 */
const CHILD_UPDATE_KINDS: ReadonlySet<string> = new Set(['tool_call', 'tool_call_update']);

export class SessionRouter implements InboundRouter {
  private readonly routes = new Map<string, Map<string, string>>();
  private readonly childRoutes = new Map<string, Map<string, ChildSessionRoute>>();
  private readonly loadingConversationByOwner = new Map<string, string>();

  constructor(
    private readonly target: SessionRouteTarget,
    private readonly logger: Logger
  ) {}

  onSessionUpdate(
    connection: AcpConnectionContext,
    params: SessionNotification,
    event: NormalizedEvent
  ): void {
    const processOwner = routeOwnerId(connection.key, connection.generation);
    const child = this.childRoutes.get(processOwner)?.get(params.sessionId);
    if (child) {
      this.forwardChildUpdate(child, connection, params, event);
      return;
    }
    const conversationId = this.resolveConversationForSession(processOwner, params.sessionId);
    if (!conversationId) {
      this.logger.warn('SessionManager: sessionUpdate for unknown sessionId', {
        processOwner,
        sessionId: params.sessionId,
      });
      return;
    }
    this.bindAnnouncedChild(processOwner, params, conversationId);
    this.target.onSessionUpdate(conversationId, connection, params, event);
  }

  onPermissionRequest(
    connection: AcpConnectionContext,
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    const processOwner = routeOwnerId(connection.key, connection.generation);
    // A subagent's permission request names its child session; the parent conversation
    // owns the permission UI, and the response goes back on this same request.
    const conversationId =
      this.childRoutes.get(processOwner)?.get(params.sessionId)?.conversationId ??
      this.resolveConversationForSession(processOwner, params.sessionId);
    if (!conversationId) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    return this.target.onPermissionRequest(conversationId, connection, params);
  }

  onCreateTerminal(
    connection: AcpConnectionContext,
    params: CreateTerminalRequest
  ): Promise<CreateTerminalResponse> {
    const conversationId = this.resolveConversationForSession(
      routeOwnerId(connection.key, connection.generation),
      params.sessionId
    );
    if (!conversationId) {
      throw new Error(`SessionManager: no conversation for ACP sessionId ${params.sessionId}`);
    }
    return this.target.onCreateTerminal(conversationId, connection, params);
  }

  register(processOwner: string, acpSessionId: string, conversationId: string): void {
    let bySession = this.routes.get(processOwner);
    if (!bySession) {
      bySession = new Map();
      this.routes.set(processOwner, bySession);
    }
    bySession.set(acpSessionId, conversationId);
  }

  unregister(processOwner: string, conversationId: string): void {
    this.unregisterChildren(processOwner, conversationId);
    const bySession = this.routes.get(processOwner);
    if (!bySession) return;
    for (const [sessionId, mappedConversationId] of bySession) {
      if (mappedConversationId === conversationId) bySession.delete(sessionId);
    }
    if (bySession.size === 0) this.routes.delete(processOwner);
  }

  beginLoad(processOwner: string, acpSessionId: string, conversationId: string): () => void {
    if (this.loadingConversationByOwner.has(processOwner)) {
      throw new Error(`SessionManager: ACP load already active for process owner ${processOwner}`);
    }
    this.loadingConversationByOwner.set(processOwner, conversationId);
    this.register(processOwner, acpSessionId, conversationId);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (this.loadingConversationByOwner.get(processOwner) === conversationId) {
        this.loadingConversationByOwner.delete(processOwner);
      }
    };
  }

  /**
   * Child session ids announced into `conversationId` on this process generation whose
   * last reported state is not `idle`. Children that ended keep their route (late child
   * updates still nest under the parent) but are not returned.
   */
  activeChildSessionIds(processOwner: string, conversationId: string): string[] {
    const byChild = this.childRoutes.get(processOwner);
    if (!byChild) return [];
    return [...byChild]
      .filter(([, route]) => route.conversationId === conversationId && route.active)
      .map(([childSessionId]) => childSessionId);
  }

  hasRoutesFor(conversationId: string): boolean {
    for (const bySession of this.routes.values()) {
      if ([...bySession.values()].includes(conversationId)) return true;
    }
    return false;
  }

  isLoadingConversation(conversationId: string): boolean {
    return [...this.loadingConversationByOwner.values()].includes(conversationId);
  }

  invalidate(processOwner: string): void {
    this.routes.delete(processOwner);
    this.childRoutes.delete(processOwner);
    this.loadingConversationByOwner.delete(processOwner);
  }

  private forwardChildUpdate(
    child: ChildSessionRoute,
    connection: AcpConnectionContext,
    params: SessionNotification,
    event: NormalizedEvent
  ): void {
    if (!CHILD_UPDATE_KINDS.has(params.update.sessionUpdate)) return;
    // Deliver under the parent's session id: the conversation must never adopt the
    // child's id as its own provider session.
    this.target.onSessionUpdate(
      child.conversationId,
      connection,
      { ...params, sessionId: child.parentSessionId },
      event
    );
  }

  private bindAnnouncedChild(
    processOwner: string,
    params: SessionNotification,
    conversationId: string
  ): void {
    const update = params.update;
    if (update.sessionUpdate !== 'subagent_update') return;
    const childSessionId = update.sessionId;
    if (!childSessionId || childSessionId === params.sessionId) return;

    // A metadata-only announcement carries no state and leaves the activity as it was.
    const state = update.state?.state;
    const existing = this.childRoutes.get(processOwner)?.get(childSessionId);
    if (
      existing?.parentSessionId === params.sessionId &&
      existing.conversationId === conversationId
    ) {
      if (state) existing.active = state !== 'idle';
      return;
    }
    if (existing || this.isKnownSessionId(childSessionId)) {
      this.logger.warn(
        'SessionManager: rejected child session announcement for a known sessionId',
        {
          processOwner,
          parentSessionId: params.sessionId,
          childSessionId,
        }
      );
      return;
    }

    let byChild = this.childRoutes.get(processOwner);
    if (!byChild) {
      byChild = new Map();
      this.childRoutes.set(processOwner, byChild);
    }
    byChild.set(childSessionId, {
      parentSessionId: params.sessionId,
      conversationId,
      active: state !== 'idle',
    });
  }

  private isKnownSessionId(sessionId: string): boolean {
    for (const bySession of this.routes.values()) {
      if (bySession.has(sessionId)) return true;
    }
    for (const byChild of this.childRoutes.values()) {
      if (byChild.has(sessionId)) return true;
    }
    return false;
  }

  private unregisterChildren(processOwner: string, conversationId: string): void {
    const byChild = this.childRoutes.get(processOwner);
    if (!byChild) return;
    for (const [childSessionId, route] of byChild) {
      if (route.conversationId === conversationId) byChild.delete(childSessionId);
    }
    if (byChild.size === 0) this.childRoutes.delete(processOwner);
  }

  private resolveConversationForSession(processOwner: string, acpSessionId: string): string | null {
    const route = this.routes.get(processOwner)?.get(acpSessionId);
    if (route) return route;
    const pending = this.loadingConversationByOwner.get(processOwner);
    if (!pending) return null;
    this.register(processOwner, acpSessionId, pending);
    return pending;
  }
}

export function routeOwnerId(key: string, generation: number): string {
  return `${key}:${generation}`;
}
