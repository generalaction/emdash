import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import type { Logger } from '@emdash/shared/logger';
import type { NormalizedEvent } from '#runtimes/acp/api';
import { isToolEvent } from '#runtimes/acp/api/reducer/event-routing';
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
  /** A Stop sent this child `session/cancel` and it has not reported `idle` since. */
  cancelRequested: boolean;
  /** Tool calls this child reported and the router forwarded into the parent. */
  readonly toolCallIds: Set<string>;
}

/** Tool calls a parent conversation reported itself; `agent` marks subagent calls. */
type ParentToolCalls = Map<string, { agent: boolean }>;

/**
 * Child-session updates that are folded into the parent conversation. They carry the
 * child's tool calls, which nest under the spawning tool call through
 * `parentToolCallId`, exactly as when the agent reports them on the parent session.
 * Everything else a child session sends (its messages, config, usage, commands)
 * belongs to the child and must not reach the parent's transcript or turn state.
 */
const CHILD_UPDATE_KINDS: ReadonlySet<string> = new Set(['tool_call', 'tool_call_update']);

const CANCELLED_PERMISSION: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };

export class SessionRouter implements InboundRouter {
  private readonly routes = new Map<string, Map<string, string>>();
  private readonly childRoutes = new Map<string, Map<string, ChildSessionRoute>>();
  /** Per process owner, per conversation: the tool calls the parent session reported. */
  private readonly parentToolCalls = new Map<string, Map<string, ParentToolCalls>>();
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
    this.recordParentToolCall(processOwner, conversationId, event);
    this.target.onSessionUpdate(conversationId, connection, params, event);
  }

  onPermissionRequest(
    connection: AcpConnectionContext,
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    const processOwner = routeOwnerId(connection.key, connection.generation);
    // A subagent's permission request names its child session; the parent conversation
    // owns the permission UI, and the response goes back on this same request. A child
    // that ended, or that a Stop is cancelling, can no longer ask: the request is cancelled.
    const child = this.childRoutes.get(processOwner)?.get(params.sessionId);
    if (child && (!child.active || child.cancelRequested)) {
      this.logger.warn('SessionManager: cancelled permission request from an inactive child', {
        processOwner,
        childSessionId: params.sessionId,
        active: child.active,
        cancelRequested: child.cancelRequested,
      });
      return Promise.resolve(CANCELLED_PERMISSION);
    }
    const conversationId =
      child?.conversationId ?? this.resolveConversationForSession(processOwner, params.sessionId);
    if (!conversationId) return Promise.resolve(CANCELLED_PERMISSION);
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
    // A root session id that a child already holds on this connection becomes the root:
    // the agent now reports it as its own session. The child route goes, so child lookup
    // cannot shadow the root route.
    const shadowing = this.childRoutes.get(processOwner)?.get(acpSessionId);
    if (shadowing) {
      this.logger.warn('SessionManager: root session registered over a child session id', {
        processOwner,
        sessionId: acpSessionId,
        childConversationId: shadowing.conversationId,
        conversationId,
      });
      this.deleteChildRoute(processOwner, acpSessionId);
    }
    let bySession = this.routes.get(processOwner);
    if (!bySession) {
      bySession = new Map();
      this.routes.set(processOwner, bySession);
    }
    bySession.set(acpSessionId, conversationId);
  }

  unregister(processOwner: string, conversationId: string): void {
    this.unregisterChildren(processOwner, conversationId);
    const parentCalls = this.parentToolCalls.get(processOwner);
    parentCalls?.delete(conversationId);
    if (parentCalls?.size === 0) this.parentToolCalls.delete(processOwner);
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

  /**
   * Marks active child `childSessionId` as being cancelled by a Stop. Returns false when it
   * is not an active child of `conversationId` or a cancel is already outstanding, so each
   * child gets one `session/cancel` until it reports `idle` (or the cancel is released).
   */
  claimChildCancel(processOwner: string, conversationId: string, childSessionId: string): boolean {
    const child = this.childRoutes.get(processOwner)?.get(childSessionId);
    if (!child || child.conversationId !== conversationId) return false;
    if (!child.active || child.cancelRequested) return false;
    child.cancelRequested = true;
    return true;
  }

  /** Releases a claim whose `session/cancel` failed, so a later Stop can retry it. */
  releaseChildCancel(processOwner: string, childSessionId: string): void {
    const child = this.childRoutes.get(processOwner)?.get(childSessionId);
    if (child) child.cancelRequested = false;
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
    this.parentToolCalls.delete(processOwner);
    this.loadingConversationByOwner.delete(processOwner);
  }

  private forwardChildUpdate(
    child: ChildSessionRoute,
    connection: AcpConnectionContext,
    params: SessionNotification,
    event: NormalizedEvent
  ): void {
    if (!CHILD_UPDATE_KINDS.has(params.update.sessionUpdate)) return;
    const processOwner = routeOwnerId(connection.key, connection.generation);
    if (!this.isNestedChildEvent(processOwner, child, event)) {
      if (event.kind === 'ignored') return;
      this.logger.warn('SessionManager: dropped child session update not nested in the parent', {
        processOwner,
        childSessionId: params.sessionId,
        kind: event.kind,
        toolCallId: 'toolCallId' in event ? event.toolCallId : undefined,
        parentToolCallId: 'parentToolCallId' in event ? event.parentToolCallId : undefined,
      });
      return;
    }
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
      if (state === 'idle') existing.cancelRequested = false;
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
      cancelRequested: false,
      toolCallIds: new Set(),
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

  /**
   * A child update reaches the parent only as a tool event provably nested in it: its
   * parent is a subagent call the parent session reported, or a call this child already
   * forwarded. Anything else (no or unknown parent, a call id the parent or another child
   * owns, a nested subagent whose state the parent never sees) could open a parent turn
   * or add a background agent the parent cannot settle.
   */
  private isNestedChildEvent(
    processOwner: string,
    child: ChildSessionRoute,
    event: NormalizedEvent
  ): boolean {
    if (!isToolEvent(event) || event.kind === 'subagent') return false;
    const parentCalls = this.parentToolCalls.get(processOwner)?.get(child.conversationId);
    if (parentCalls?.has(event.toolCallId)) return false;
    if (this.ownedByOtherChild(processOwner, child, event.toolCallId)) return false;
    if (child.toolCallIds.has(event.toolCallId)) {
      return (
        event.parentToolCallId === null ||
        this.isChildParent(child, parentCalls, event.parentToolCallId)
      );
    }
    if (event.parentToolCallId === null) return false;
    if (!this.isChildParent(child, parentCalls, event.parentToolCallId)) return false;
    child.toolCallIds.add(event.toolCallId);
    return true;
  }

  private isChildParent(
    child: ChildSessionRoute,
    parentCalls: ParentToolCalls | undefined,
    parentToolCallId: string
  ): boolean {
    return (
      parentCalls?.get(parentToolCallId)?.agent === true || child.toolCallIds.has(parentToolCallId)
    );
  }

  private ownedByOtherChild(
    processOwner: string,
    child: ChildSessionRoute,
    toolCallId: string
  ): boolean {
    for (const other of this.childRoutes.get(processOwner)?.values() ?? []) {
      if (other !== child && other.toolCallIds.has(toolCallId)) return true;
    }
    return false;
  }

  private recordParentToolCall(
    processOwner: string,
    conversationId: string,
    event: NormalizedEvent
  ): void {
    if (!isToolEvent(event)) return;
    let byConversation = this.parentToolCalls.get(processOwner);
    if (!byConversation) {
      byConversation = new Map();
      this.parentToolCalls.set(processOwner, byConversation);
    }
    let calls = byConversation.get(conversationId);
    if (!calls) {
      calls = new Map();
      byConversation.set(conversationId, calls);
    }
    const agent = event.kind === 'subagent' || calls.get(event.toolCallId)?.agent === true;
    calls.set(event.toolCallId, { agent });
  }

  private deleteChildRoute(processOwner: string, childSessionId: string): void {
    const byChild = this.childRoutes.get(processOwner);
    if (!byChild) return;
    byChild.delete(childSessionId);
    if (byChild.size === 0) this.childRoutes.delete(processOwner);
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
