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
   * An update on child session `childSessionId` of `conversationId`: the child's own
   * transcript, never the parent's. `params.sessionId` is the child's id.
   */
  onChildSessionUpdate(
    conversationId: string,
    childSessionId: string,
    connection: AcpConnectionContext,
    params: SessionNotification,
    event: NormalizedEvent
  ): void;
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
  /** Whether the child is working, including a resume reported on its own session. */
  active: boolean;
  /** The child requested work before the parent's running state arrived. */
  activityBeforeState: boolean;
  /** A replay announced this child without ever reporting its state. */
  replayUnstated: boolean;
  /** The current run ended (`idle`); the next activity without a new link is a new run. */
  runEnded: boolean;
  /**
   * A Stop's claim on the current run: its cancel was sent once. `mark` is that Stop's call
   * mark: a run linked later whose call is at or below it existed at the Stop, so it is the
   * claimed run and inherits the claim. Cleared on `idle`, a newer run, a released cancel,
   * or route removal.
   */
  claim: { token: number; mark: number } | null;
  /**
   * The parent call behind the child's current run (a `callKey`): the launch, or the call that
   * resumed it. Null while the current run is not linked yet.
   */
  runCallId: string | null;
}

/**
 * Per conversation on one process owner: numbered calls and the latest Stop mark. Calls of the
 * root session and of its subagents share one order, so a Stop covers a call whichever session
 * made it, including one that launches a nested subagent.
 */
interface ConversationCalls {
  /** `callKey` → its order among the calls the conversation's sessions reported. Bounded. */
  readonly numbers: Map<string, number>;
  next: number;
  /** The highest call number covered by a Stop; -1 before the first Stop. */
  stopMark: number;
  /** Child session id → the call (`callKey`) whose launch result named it. Bounded. */
  readonly launchByChild: Map<string, string>;
  childCount: number;
}

/** A tool call by the session that made it: ids are only unique per session. */
function callKey(sessionId: string, toolCallId: string): string {
  return JSON.stringify([sessionId, toolCallId]);
}

const CANCELLED_PERMISSION: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
/** Child sessions routed per conversation; the oldest settled child is dropped beyond this. */
export const CHILD_SESSION_LIMIT = 256;
/** Parent calls numbered per conversation; the oldest number is dropped beyond this. */
const CALL_NUMBER_LIMIT = 4096;
/** Launch results remembered per conversation for children not announced yet. */
const LAUNCH_RESULT_LIMIT = 256;
/** Retired child ids remembered across conversation teardown and cap eviction. */
const RETIRED_CHILD_LIMIT = 1024;

type Resolved =
  | { kind: 'child'; childSessionId: string; route: ChildSessionRoute }
  | { kind: 'root'; conversationId: string };

export class SessionRouter implements InboundRouter {
  private readonly routes = new Map<string, Map<string, string>>();
  private readonly childRoutes = new Map<string, Map<string, ChildSessionRoute>>();
  private readonly calls = new Map<string, Map<string, ConversationCalls>>();
  /**
   * Child ids removed by teardown or eviction, with the owner and conversation they had.
   * The same conversation can reclaim them by replaying history or reporting a new run.
   * While retired, an id cannot be adopted as a root or bound to another conversation.
   * Beyond RETIRED_CHILD_LIMIT the oldest entry is forgotten.
   */
  private readonly retiredChildren = new Map<
    string,
    { processOwner: string; conversationId: string; capEvicted: boolean; replayToken?: symbol }
  >();
  private nextClaimToken = 1;
  private readonly loadingConversationByOwner = new Map<
    string,
    { conversationId: string; token: symbol }
  >();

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
    if (!this.bindAnnouncedChild(processOwner, params, conversationId, connection)) return;
    this.recordCall(processOwner, conversationId, params.sessionId, connection, event);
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
      resolved.route.activityBeforeState = true;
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
    if (resolved.kind === 'child') {
      resolved.route.activityBeforeState = true;
      return this.target.onCreateTerminal(resolved.route.conversationId, connection, params);
    }
    return this.target.onCreateTerminal(resolved.conversationId, connection, params);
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
    // A load of a subagent's session would hand that subagent's traffic to this conversation.
    if (!this.register(processOwner, acpSessionId, conversationId)) {
      throw new Error(`SessionManager: ACP session ${acpSessionId} belongs to a subagent`);
    }
    const load = { conversationId, token: Symbol() };
    this.loadingConversationByOwner.set(processOwner, load);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (this.loadingConversationByOwner.get(processOwner) === load) {
        this.loadingConversationByOwner.delete(processOwner);
        for (const route of this.childRoutes.get(processOwner)?.values() ?? []) {
          if (route.conversationId !== conversationId || !route.replayUnstated) continue;
          route.replayUnstated = false;
          route.active = false;
          route.activityBeforeState = false;
          route.runEnded = true;
          route.claim = null;
        }
        this.evictSettledChildren(processOwner, conversationId);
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
    return [...this.loadingConversationByOwner.values()].some(
      (load) => load.conversationId === conversationId
    );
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
    const loading = this.loadingConversationByOwner.get(processOwner)?.conversationId;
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
    const replaying =
      this.loadingConversationByOwner.get(processOwner)?.conversationId === route.conversationId;
    if (
      !route.active &&
      !replaying &&
      (event.kind === 'message' || event.kind === 'thinking' || event.kind === 'tool_call')
    ) {
      route.activityBeforeState = true;
    }
    // The parent's message to the child starts a run; its id is the call that did it.
    if (
      update.sessionUpdate === 'session_message' &&
      update.senderSessionId === route.parentSessionId &&
      update.messageId
    ) {
      const call = callKey(route.parentSessionId, update.messageId);
      if (route.runCallId !== call && (route.active || !replaying)) {
        // A new task is evidence of a resume even if its running announcement arrives later.
        route.active = true;
        this.linkRun(processOwner, childSessionId, route, call, connection);
      }
    }
    // A child announces its own children on its session, and its calls may launch them.
    if (!this.bindAnnouncedChild(processOwner, params, route.conversationId, connection)) return;
    this.recordCall(processOwner, route.conversationId, childSessionId, connection, event);
    this.target.onChildSessionUpdate(
      route.conversationId,
      childSessionId,
      connection,
      params,
      event
    );
  }

  private markChildActive(route: ChildSessionRoute): void {
    if (route.runEnded) route.runCallId = null;
    route.active = true;
    route.activityBeforeState = false;
    route.runEnded = false;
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
    if (route.runCallId === callId) return;
    route.runCallId = callId;
    if (route.active) route.runEnded = false;
    if (route.claim) {
      const run = this.calls.get(processOwner)?.get(route.conversationId)?.numbers.get(callId);
      if (run === undefined || run <= route.claim.mark) return;
      route.claim = null;
    }
    this.cancelIfCovered(processOwner, childSessionId, route, connection);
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

  private retire(
    childSessionId: string,
    processOwner: string,
    conversationId: string,
    capEvicted = false
  ): void {
    this.retiredChildren.delete(childSessionId);
    const load = this.loadingConversationByOwner.get(processOwner);
    this.retiredChildren.set(childSessionId, {
      processOwner,
      conversationId,
      capEvicted,
      ...(load?.conversationId === conversationId ? { replayToken: load.token } : {}),
    });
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
  ): boolean {
    const update = params.update;
    if (update.sessionUpdate !== 'subagent_update') return true;
    const childSessionId = update.sessionId;
    if (!childSessionId || childSessionId === params.sessionId) return true;

    // A metadata-only announcement carries no state and leaves the activity as it was.
    const state = update.state?.state;
    const running = state === 'running' || state === 'requires_action';
    const existing = this.childRoutes.get(processOwner)?.get(childSessionId);
    if (
      existing?.parentSessionId === params.sessionId &&
      existing.conversationId === conversationId
    ) {
      if (state !== undefined) existing.replayUnstated = false;
      if (state === 'idle') {
        const newlySettled = !existing.runEnded || existing.activityBeforeState;
        existing.active = false;
        existing.activityBeforeState = false;
        existing.runEnded = true;
        existing.claim = null;
        if (newlySettled) {
          // Move to the back so eviction drops the oldest settled children first.
          const byChild = this.childRoutes.get(processOwner)!;
          byChild.delete(childSessionId);
          byChild.set(childSessionId, existing);
          this.evictSettledChildren(processOwner, conversationId);
        }
      } else if (running) {
        // `unknown` is no activity: agents report it for children that already went idle.
        const resumed = !existing.active;
        this.markChildActive(existing);
        if (resumed) this.cancelIfCovered(processOwner, childSessionId, existing, connection);
      }
      return true;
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
      return true;
    }
    const load = this.loadingConversationByOwner.get(processOwner);
    const replaying = load?.conversationId === conversationId;
    // A fresh replay can reintroduce this conversation's history. Trailing idle or metadata
    // reports from the current activation cannot reclaim a route evicted by the cap.
    if (retired?.capEvicted && !running && (!replaying || load.token === retired.replayToken)) {
      return false;
    }
    if (retired) this.retiredChildren.delete(childSessionId);
    let byChild = this.childRoutes.get(processOwner);
    if (!byChild) {
      byChild = new Map();
      this.childRoutes.set(processOwner, byChild);
    }
    const route: ChildSessionRoute = {
      parentSessionId: params.sessionId,
      conversationId,
      // An announcement without a state is a child starting work; `unknown` confirms none.
      active: state === undefined || running,
      activityBeforeState: false,
      replayUnstated: state === undefined && replaying,
      runEnded: state === 'idle',
      claim: null,
      runCallId: null,
    };
    byChild.set(childSessionId, route);
    const calls = this.conversationCalls(processOwner, conversationId);
    calls.childCount += 1;
    // The launch result that names this child may have come first.
    const launchCall = calls.launchByChild.get(childSessionId);
    calls.launchByChild.delete(childSessionId);
    if (launchCall) this.linkRun(processOwner, childSessionId, route, launchCall, connection);
    this.evictSettledChildren(processOwner, conversationId);
    return true;
  }

  private evictSettledChildren(processOwner: string, conversationId: string): void {
    const byChild = this.childRoutes.get(processOwner);
    const calls = this.calls.get(processOwner)?.get(conversationId);
    if (!byChild || !calls || calls.childCount <= CHILD_SESSION_LIMIT) return;
    const protectedIds = new Set<string>();
    for (const [id, route] of byChild) {
      if (route.conversationId !== conversationId) continue;
      if (!route.active && !route.activityBeforeState) continue;
      // An idle ancestor must still be able to report the end of a descendant's run.
      let childId = id;
      let child: ChildSessionRoute | undefined = route;
      while (child?.conversationId === conversationId && !protectedIds.has(childId)) {
        protectedIds.add(childId);
        childId = child.parentSessionId;
        child = byChild.get(childId);
      }
    }
    for (const [childSessionId, route] of byChild) {
      if (calls.childCount <= CHILD_SESSION_LIMIT) break;
      if (route.conversationId !== conversationId || protectedIds.has(childSessionId)) continue;
      byChild.delete(childSessionId);
      calls.launchByChild.delete(childSessionId);
      this.retire(childSessionId, processOwner, conversationId, true);
      calls.childCount -= 1;
    }
  }

  /**
   * Numbers each tool call a session of the conversation reports, in order. A launch result
   * that names the child it started (`agentId`) ties that child to its launching call when
   * the parent's first message to the child has not done so.
   */
  private recordCall(
    processOwner: string,
    conversationId: string,
    sessionId: string,
    connection: AcpConnectionContext,
    event: NormalizedEvent
  ): void {
    if (!isToolEvent(event)) return;
    const calls = this.conversationCalls(processOwner, conversationId);
    const call = callKey(sessionId, event.toolCallId);
    if (!calls.numbers.has(call)) {
      calls.numbers.set(call, calls.next++);
      if (calls.numbers.size > CALL_NUMBER_LIMIT) {
        const oldest = calls.numbers.keys().next().value;
        if (oldest !== undefined) calls.numbers.delete(oldest);
      }
    }
    if (event.kind !== 'subagent' || !event.agentId) return;
    const route = this.childRoutes.get(processOwner)?.get(event.agentId);
    if (route) {
      if (route.conversationId === conversationId && route.runCallId === null) {
        this.linkRun(processOwner, event.agentId, route, call, connection);
      }
      return;
    }
    const retired = this.retiredChildren.get(event.agentId);
    const replay = this.loadingConversationByOwner.get(processOwner);
    if (
      retired &&
      (retired.conversationId !== conversationId ||
        (retired.capEvicted &&
          (replay?.conversationId !== conversationId || replay.token === retired.replayToken)))
    ) {
      return;
    }
    calls.launchByChild.set(event.agentId, call);
    if (calls.launchByChild.size > LAUNCH_RESULT_LIMIT) {
      const oldest = calls.launchByChild.keys().next().value;
      if (oldest !== undefined) calls.launchByChild.delete(oldest);
    }
  }

  private conversationCalls(processOwner: string, conversationId: string): ConversationCalls {
    let byConversation = this.calls.get(processOwner);
    if (!byConversation) {
      byConversation = new Map();
      this.calls.set(processOwner, byConversation);
    }
    let calls = byConversation.get(conversationId);
    if (!calls) {
      calls = {
        numbers: new Map(),
        next: 0,
        stopMark: -1,
        launchByChild: new Map(),
        childCount: 0,
      };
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

export function routeOwnerId(key: string, generation: number): string {
  return `${key}:${generation}`;
}
