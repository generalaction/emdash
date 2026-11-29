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
  /**
   * A Stop covers `childSessionId`: its current run was started by a call the parent had
   * reported when the Stop was pressed, but the run only became known afterwards. The
   * router has already claimed the child's cancel.
   */
  onChildStopDue(
    conversationId: string,
    connection: AcpConnectionContext,
    claim: ChildStopClaim
  ): void;
}

/** A Stop's claim on one run of a child; `token` identifies the claim for a release. */
export interface ChildStopClaim {
  childSessionId: string;
  token: number;
}

/**
 * A child session announced by an ACP `subagent_update` on its parent session. It is bound
 * to the connection generation (process owner) and parent conversation that announced it.
 */
interface ChildSessionRoute {
  readonly parentSessionId: string;
  readonly conversationId: string;
  /** False once the parent reported the child `idle`; a later `running` sets it again. */
  active: boolean;
  /** The current run ended (`idle`); the next activity without a new link is a new run. */
  runEnded: boolean;
  /**
   * A Stop's claim on the current run: its cancel was sent once. `mark` is that Stop's call
   * mark: a run linked later whose call is at or below it existed at the Stop, so it is the
   * claimed run and inherits the claim. Cleared on `idle`, a newer run, a released cancel,
   * or route removal.
   */
  claim: { token: number; mark: number } | null;
  /** Child tool events held while the conversation loads and the launch is unknown. */
  held: { connection: AcpConnectionContext; params: SessionNotification; event: NormalizedEvent }[];
  /**
   * The parent's Agent call that launched the child: the id of the first message the parent
   * sent the child, or the launch result that names it. Every forwarded child tool event
   * nests under it.
   */
  launchCallId: string | null;
  /**
   * The parent call behind the child's current run: the launch, or the call that resumed it.
   * Null while the current run is not linked yet.
   */
  runCallId: string | null;
  /** Calls the child reported itself, so deeper nesting inside the child is kept. Bounded. */
  readonly ownCalls: Set<string>;
}

/** Per conversation on one process owner: numbered parent calls and the latest Stop mark. */
interface ConversationCalls {
  /** Parent tool call id → its order among the calls the parent reported. Bounded. */
  readonly numbers: Map<string, number>;
  next: number;
  /** The highest call number covered by a Stop; -1 before the first Stop. */
  stopMark: number;
  /** Child session id → the call whose launch result named it, for a later announcement. Bounded. */
  readonly launchByChild: Map<string, string>;
}

/**
 * Child-session updates that are folded into the parent conversation: the child's tool
 * calls, nested under the Agent call that launched the child. Everything else a child
 * session sends (its messages, config, usage, commands) belongs to the child and must not
 * reach the parent's transcript or turn state.
 */
const CHILD_UPDATE_KINDS: ReadonlySet<string> = new Set(['tool_call', 'tool_call_update']);
const CANCELLED_PERMISSION: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
/** Parent calls numbered per conversation; the oldest number is dropped beyond this. */
const CALL_NUMBER_LIMIT = 4096;
/** Own calls remembered per child for deeper nesting; the oldest is dropped beyond this. */
const CHILD_CALL_LIMIT = 512;
/** Launch results remembered per conversation for children not announced yet. */
const LAUNCH_RESULT_LIMIT = 256;
/** Child ids of torn-down conversations remembered; the oldest entry is dropped beyond this. */
const RETIRED_CHILD_LIMIT = 1024;
/** Child tool events held per child while a load replays it before its link. */
const HELD_EVENT_LIMIT = 256;

type Resolved =
  | { kind: 'child'; childSessionId: string; route: ChildSessionRoute }
  | { kind: 'root'; conversationId: string };

export class SessionRouter implements InboundRouter {
  private readonly routes = new Map<string, Map<string, string>>();
  private readonly childRoutes = new Map<string, Map<string, ChildSessionRoute>>();
  private readonly calls = new Map<string, Map<string, ConversationCalls>>();
  /**
   * Child ids whose conversation was torn down, with the owner and conversation they had.
   * Their agent may still send on them: until the same conversation announces the id again
   * (on any process owner, which reclaims it), its traffic is dropped, and no other
   * conversation may adopt it as a root or bind it as a child. Bounded: beyond
   * RETIRED_CHILD_LIMIT the oldest entry is forgotten, and that id becomes unknown again.
   */
  private readonly retiredChildren = new Map<
    string,
    { processOwner: string; conversationId: string }
  >();
  private nextClaimToken = 1;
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
    const resolved = this.resolve(processOwner, params.sessionId, { adoptWhileLoading: true });
    if (!resolved) {
      this.logger.warn('SessionManager: sessionUpdate for unknown sessionId', {
        processOwner,
        sessionId: params.sessionId,
      });
      return;
    }
    if (resolved.kind === 'child') {
      this.onChildUpdate(processOwner, resolved, connection, params, event);
      return;
    }
    const conversationId = resolved.conversationId;
    this.bindAnnouncedChild(processOwner, params, conversationId, connection);
    this.recordParentCall(processOwner, conversationId, connection, event);
    this.target.onSessionUpdate(conversationId, connection, params, event);
  }

  onPermissionRequest(
    connection: AcpConnectionContext,
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    const processOwner = routeOwnerId(connection.key, connection.generation);
    const resolved = this.resolve(processOwner, params.sessionId, { adoptWhileLoading: false });
    if (!resolved) return Promise.resolve(CANCELLED_PERMISSION);
    if (resolved.kind === 'child') {
      // A subagent's request goes to the parent conversation's permission UI and is answered
      // on the same request. Being idle is no reason to refuse: a resumed child can ask
      // before its `running` update. A run a Stop has claimed can no longer ask.
      if (resolved.route.claim) {
        this.logger.warn('SessionManager: cancelled permission request from a stopping child', {
          processOwner,
          childSessionId: resolved.childSessionId,
        });
        return Promise.resolve(CANCELLED_PERMISSION);
      }
      return this.target.onPermissionRequest(resolved.route.conversationId, connection, params);
    }
    return this.target.onPermissionRequest(resolved.conversationId, connection, params);
  }

  onCreateTerminal(
    connection: AcpConnectionContext,
    params: CreateTerminalRequest
  ): Promise<CreateTerminalResponse> {
    const processOwner = routeOwnerId(connection.key, connection.generation);
    const resolved = this.resolve(processOwner, params.sessionId, { adoptWhileLoading: false });
    if (!resolved) {
      throw new Error(`SessionManager: no conversation for ACP sessionId ${params.sessionId}`);
    }
    const conversationId =
      resolved.kind === 'child' ? resolved.route.conversationId : resolved.conversationId;
    return this.target.onCreateTerminal(conversationId, connection, params);
  }

  /**
   * Routes root session `acpSessionId` to `conversationId`. Refused (and logged) when the id
   * is a live child on this process owner: a child is never rebound by a load or a root
   * registration.
   */
  register(processOwner: string, acpSessionId: string, conversationId: string): boolean {
    // A child id is refused on every process owner: Claude's agent ids are durable, so the
    // same id can be live on another connection of the same conversation.
    const child = this.liveChild(acpSessionId);
    if (child || this.retiredChildren.has(acpSessionId)) {
      this.logger.warn('SessionManager: refused root session registration for a child session id', {
        processOwner,
        sessionId: acpSessionId,
        childConversationId: child?.conversationId,
        conversationId,
      });
      return false;
    }
    let bySession = this.routes.get(processOwner);
    if (!bySession) {
      bySession = new Map();
      this.routes.set(processOwner, bySession);
    }
    bySession.set(acpSessionId, conversationId);
    return true;
  }

  unregister(processOwner: string, conversationId: string): void {
    const byChild = this.childRoutes.get(processOwner);
    if (byChild) {
      for (const [childSessionId, route] of byChild) {
        if (route.conversationId !== conversationId) continue;
        byChild.delete(childSessionId);
        this.retire(childSessionId, processOwner, conversationId);
      }
      if (byChild.size === 0) this.childRoutes.delete(processOwner);
    }
    const calls = this.calls.get(processOwner);
    calls?.delete(conversationId);
    if (calls?.size === 0) this.calls.delete(processOwner);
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
      // The replay is over: events still waiting for a link never get one.
      for (const [childSessionId, route] of this.childRoutes.get(processOwner) ?? []) {
        if (route.conversationId !== conversationId || route.held.length === 0) continue;
        this.logger.warn('SessionManager: dropped child updates held for a link that never came', {
          processOwner,
          childSessionId,
          count: route.held.length,
        });
        route.held = [];
      }
    };
  }

  /**
   * Stop pressed for `conversationId`. Synchronously records the high-water mark of the
   * parent calls reported so far, then claims and returns every active child of the
   * conversation not claimed yet: each one's current run was started by a call at or below
   * the mark, or is not tied to a call yet (it was announced before this Stop). A run that
   * becomes known later is due for cancel then if its call is at or below the mark (see
   * `linkRun`), so a child launched by a later call is never cancelled by this Stop.
   */
  requestStop(processOwner: string, conversationId: string): ChildStopClaim[] {
    const calls = this.conversationCalls(processOwner, conversationId);
    calls.stopMark = calls.next - 1;
    const claimed: ChildStopClaim[] = [];
    for (const [childSessionId, route] of this.childRoutes.get(processOwner) ?? []) {
      if (route.conversationId !== conversationId || !route.active || route.claim) continue;
      claimed.push(this.claim(childSessionId, route, calls.stopMark));
    }
    return claimed;
  }

  /**
   * Releases claim `token` after its `session/cancel` failed, so a later Stop can retry.
   * A newer claim on the child (a later Stop, a newer run) is left alone.
   */
  releaseChildCancel(processOwner: string, conversationId: string, claim: ChildStopClaim): void {
    const route = this.childRoutes.get(processOwner)?.get(claim.childSessionId);
    if (route?.conversationId !== conversationId || route.claim?.token !== claim.token) return;
    route.claim = null;
  }

  /** Children announced into `conversationId` that have not reported `idle`. */
  activeChildSessionIds(processOwner: string, conversationId: string): string[] {
    return [...(this.childRoutes.get(processOwner) ?? [])]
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
    this.calls.delete(processOwner);
    for (const [childSessionId, retired] of this.retiredChildren) {
      if (retired.processOwner === processOwner) this.retiredChildren.delete(childSessionId);
    }
    this.loadingConversationByOwner.delete(processOwner);
  }

  /**
   * The one lookup for every session id an agent sends: a live child first, then a root
   * route. Only session updates may adopt an unknown id for the conversation being loaded
   * (a load can rebind the requested id); permission and terminal requests never do.
   */
  private resolve(
    processOwner: string,
    sessionId: string,
    options: { adoptWhileLoading: boolean }
  ): Resolved | null {
    const route = this.childRoutes.get(processOwner)?.get(sessionId);
    if (route) return { kind: 'child', childSessionId: sessionId, route };
    const conversationId = this.routes.get(processOwner)?.get(sessionId);
    if (conversationId) return { kind: 'root', conversationId };
    if (!options.adoptWhileLoading || this.retiredChildren.has(sessionId)) return null;
    const loading = this.loadingConversationByOwner.get(processOwner);
    if (!loading || !this.register(processOwner, sessionId, loading)) return null;
    return { kind: 'root', conversationId: loading };
  }

  private onChildUpdate(
    processOwner: string,
    resolved: Extract<Resolved, { kind: 'child' }>,
    connection: AcpConnectionContext,
    params: SessionNotification,
    event: NormalizedEvent
  ): void {
    const { route, childSessionId } = resolved;
    const update = params.update;
    if (update.sessionUpdate === 'session_message') {
      // The parent's message to the child starts a run; its id is the call that did it.
      if (update.senderSessionId === route.parentSessionId && update.messageId) {
        this.linkRun(processOwner, childSessionId, route, update.messageId, connection);
      }
      return;
    }
    if (!CHILD_UPDATE_KINDS.has(update.sessionUpdate)) return;
    if (
      route.launchCallId === null &&
      this.loadingConversationByOwner.get(processOwner) === route.conversationId
    ) {
      // A replay can send a child's tool calls before the message that links it (a child
      // transcript with no leading text): hold them until the link, or the end of the load.
      if (route.held.length < HELD_EVENT_LIMIT) route.held.push({ connection, params, event });
      else
        this.logger.warn('SessionManager: dropped child update beyond the held limit', {
          processOwner,
          childSessionId,
        });
      return;
    }
    this.forwardChildEvent(processOwner, childSessionId, route, connection, params, event);
  }

  private forwardChildEvent(
    processOwner: string,
    childSessionId: string,
    route: ChildSessionRoute,
    connection: AcpConnectionContext,
    params: SessionNotification,
    event: NormalizedEvent
  ): void {
    const nested = this.nestChildEvent(processOwner, route, event);
    if (!nested) {
      if (event.kind === 'ignored') return;
      this.logger.warn('SessionManager: dropped child session update', {
        processOwner,
        childSessionId,
        kind: event.kind,
        launchCallId: route.launchCallId,
      });
      return;
    }
    // Deliver under the parent's session id: the conversation must never adopt the
    // child's id as its own provider session.
    this.target.onSessionUpdate(
      route.conversationId,
      connection,
      { ...params, sessionId: route.parentSessionId },
      nested
    );
  }

  /**
   * Attaches a child tool event under the child's launching Agent call. A parent the event
   * names is kept only when it is one of the child's own calls (deeper nesting); otherwise
   * the launching call is the parent. So a forwarded child event always has a parent. A
   * child's own Agent calls are dropped: their state reaches only the child. An event is
   * dropped while the launching call is unknown, or when its id is a call the parent or
   * another child of this conversation reported.
   */
  private nestChildEvent(
    processOwner: string,
    route: ChildSessionRoute,
    event: NormalizedEvent
  ): NormalizedEvent | null {
    if (!isToolEvent(event) || event.kind === 'subagent') return null;
    if (route.launchCallId === null) return null;
    const calls = this.calls.get(processOwner)?.get(route.conversationId);
    if (calls?.numbers.has(event.toolCallId)) return null;
    if (this.ownedByOtherChild(processOwner, route, event.toolCallId)) return null;
    const parentToolCallId =
      event.parentToolCallId !== null && route.ownCalls.has(event.parentToolCallId)
        ? event.parentToolCallId
        : route.launchCallId;
    addBounded(route.ownCalls, event.toolCallId, CHILD_CALL_LIMIT);
    return { ...event, parentToolCallId };
  }

  private ownedByOtherChild(
    processOwner: string,
    route: ChildSessionRoute,
    toolCallId: string
  ): boolean {
    for (const other of this.childRoutes.get(processOwner)?.values() ?? []) {
      if (
        other !== route &&
        other.conversationId === route.conversationId &&
        other.ownCalls.has(toolCallId)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * A run of `route` was started by parent call `callId`. If a Stop claimed the child before
   * this link and the call existed at that Stop, this is the claimed run: it inherits the
   * claim and gets no second cancel. A run newer than the claim drops it. The run is then
   * due for cancel if a Stop's mark covers its call (see `cancelIfCovered`).
   */
  private linkRun(
    processOwner: string,
    childSessionId: string,
    route: ChildSessionRoute,
    callId: string,
    connection: AcpConnectionContext
  ): void {
    const firstLink = route.launchCallId === null;
    route.launchCallId ??= callId;
    if (route.runCallId === callId) return;
    route.runCallId = callId;
    route.runEnded = false;
    if (route.claim) {
      const run = this.calls.get(processOwner)?.get(route.conversationId)?.numbers.get(callId);
      if (run === undefined || run <= route.claim.mark) {
        this.releaseHeld(processOwner, childSessionId, route, firstLink);
        return;
      }
      route.claim = null;
    }
    this.cancelIfCovered(processOwner, childSessionId, route, connection);
    this.releaseHeld(processOwner, childSessionId, route, firstLink);
  }

  /** Forwards the events held for this child's link, in order. */
  private releaseHeld(
    processOwner: string,
    childSessionId: string,
    route: ChildSessionRoute,
    firstLink: boolean
  ): void {
    if (!firstLink || route.held.length === 0) return;
    const held = route.held;
    route.held = [];
    for (const entry of held) {
      this.forwardChildEvent(
        processOwner,
        childSessionId,
        route,
        entry.connection,
        entry.params,
        entry.event
      );
    }
  }

  /**
   * An active child whose linked run is not claimed is due for cancel when the latest Stop's
   * mark covers the run's call: the call existed when that Stop was pressed.
   */
  private cancelIfCovered(
    processOwner: string,
    childSessionId: string,
    route: ChildSessionRoute,
    connection: AcpConnectionContext
  ): void {
    if (!route.active || route.claim || route.runCallId === null) return;
    const calls = this.calls.get(processOwner)?.get(route.conversationId);
    const run = calls?.numbers.get(route.runCallId);
    if (!calls || run === undefined || run > calls.stopMark) return;
    this.target.onChildStopDue(
      route.conversationId,
      connection,
      this.claim(childSessionId, route, calls.stopMark)
    );
  }

  private claim(childSessionId: string, route: ChildSessionRoute, mark: number): ChildStopClaim {
    const token = this.nextClaimToken++;
    route.claim = { token, mark };
    return { childSessionId, token };
  }

  private retire(childSessionId: string, processOwner: string, conversationId: string): void {
    this.retiredChildren.delete(childSessionId);
    this.retiredChildren.set(childSessionId, { processOwner, conversationId });
    if (this.retiredChildren.size > RETIRED_CHILD_LIMIT) {
      const oldest = this.retiredChildren.keys().next().value;
      if (oldest !== undefined) this.retiredChildren.delete(oldest);
    }
  }

  private bindAnnouncedChild(
    processOwner: string,
    params: SessionNotification,
    conversationId: string,
    connection: AcpConnectionContext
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
      if (state === 'idle') {
        existing.active = false;
        existing.runEnded = true;
        existing.claim = null;
      } else if (state) {
        const resumed = !existing.active;
        if (resumed && existing.runEnded) {
          // Activity after `idle` with no new link yet: a new run whose call is not known.
          existing.runCallId = null;
          existing.runEnded = false;
        }
        existing.active = true;
        if (resumed) this.cancelIfCovered(processOwner, childSessionId, existing, connection);
      }
      return;
    }
    const retired = this.retiredChildren.get(childSessionId);
    if (
      existing ||
      this.isKnownSessionId(childSessionId) ||
      (retired && retired.conversationId !== conversationId)
    ) {
      this.logger.warn(
        'SessionManager: rejected child session announcement for a known sessionId',
        { processOwner, parentSessionId: params.sessionId, childSessionId }
      );
      return;
    }
    // The same conversation announces its own child again (a replay, a resume): reclaim it.
    if (retired) this.retiredChildren.delete(childSessionId);
    let byChild = this.childRoutes.get(processOwner);
    if (!byChild) {
      byChild = new Map();
      this.childRoutes.set(processOwner, byChild);
    }
    const route: ChildSessionRoute = {
      parentSessionId: params.sessionId,
      conversationId,
      active: state !== 'idle',
      runEnded: state === 'idle',
      claim: null,
      held: [],
      launchCallId: null,
      runCallId: null,
      ownCalls: new Set(),
    };
    byChild.set(childSessionId, route);
    // The launch result that names this child may have come first.
    const launchCall = this.calls
      .get(processOwner)
      ?.get(conversationId)
      ?.launchByChild.get(childSessionId);
    if (launchCall) this.linkRun(processOwner, childSessionId, route, launchCall, connection);
  }

  /**
   * Numbers each tool call the parent reports, in order. A launch result that names the
   * child it started (`agentId`) ties that child to its launching call when the parent's
   * first message to the child has not done so.
   */
  private recordParentCall(
    processOwner: string,
    conversationId: string,
    connection: AcpConnectionContext,
    event: NormalizedEvent
  ): void {
    if (!isToolEvent(event)) return;
    const calls = this.conversationCalls(processOwner, conversationId);
    if (!calls.numbers.has(event.toolCallId)) {
      calls.numbers.set(event.toolCallId, calls.next++);
      if (calls.numbers.size > CALL_NUMBER_LIMIT) {
        const oldest = calls.numbers.keys().next().value;
        if (oldest !== undefined) calls.numbers.delete(oldest);
      }
    }
    if (event.kind !== 'subagent' || !event.agentId) return;
    calls.launchByChild.set(event.agentId, event.toolCallId);
    if (calls.launchByChild.size > LAUNCH_RESULT_LIMIT) {
      const oldest = calls.launchByChild.keys().next().value;
      if (oldest !== undefined) calls.launchByChild.delete(oldest);
    }
    const route = this.childRoutes.get(processOwner)?.get(event.agentId);
    if (route?.conversationId !== conversationId || route.runCallId !== null) return;
    this.linkRun(processOwner, event.agentId, route, event.toolCallId, connection);
  }

  private conversationCalls(processOwner: string, conversationId: string): ConversationCalls {
    let byConversation = this.calls.get(processOwner);
    if (!byConversation) {
      byConversation = new Map();
      this.calls.set(processOwner, byConversation);
    }
    let calls = byConversation.get(conversationId);
    if (!calls) {
      calls = { numbers: new Map(), next: 0, stopMark: -1, launchByChild: new Map() };
      byConversation.set(conversationId, calls);
    }
    return calls;
  }

  private liveChild(sessionId: string): ChildSessionRoute | undefined {
    for (const byChild of this.childRoutes.values()) {
      const route = byChild.get(sessionId);
      if (route) return route;
    }
    return undefined;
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
}

function addBounded(set: Set<string>, value: string, limit: number): void {
  set.delete(value);
  set.add(value);
  if (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export function routeOwnerId(key: string, generation: number): string {
  return `${key}:${generation}`;
}
