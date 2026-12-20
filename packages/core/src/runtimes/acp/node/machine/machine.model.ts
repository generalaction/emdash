/**
 * Exhaustive state-space exploration of the ACP session machine (invariants report 2).
 *
 * The transition functions are the REAL `decide` / `evolve` from `./machine`. Only the
 * environment is modelled: which events `SessionCell` can apply in which phase, how the cell
 * interprets effects (a `sendPrompt` effect re-dispatches `Prompt`; `settleAgents: all` settles
 * every background agent, so the running count drops to 0), and the provider (a prompt call in
 * flight that later resolves or rejects, idle agent messages with their 250 ms quiesce timer,
 * background agents, permission requests of the conversation and of child sessions). Effects are
 * drained FIFO, nested effects appended, exactly like `createMachineEffectDriver`.
 *
 * Bounds: at most MAX_PROMPTS prompts ever submitted, MAX_PERMS permission requests ever made,
 * at most MAX_BG background agents running at once. Within those bounds the search runs to a
 * fixpoint over canonical states (`nextTurnIndex` and timestamps abstracted), so every reachable
 * state and every enabled transition is checked, for every trace length.
 */
import { isOk } from '@emdash/shared';
import type { AcpPermissionRequest, QueuedPrompt } from '#runtimes/acp/api';
import { makeTurnId } from '#runtimes/acp/api';
import {
  decide,
  type Command,
  type DomainEvent,
  type Effect,
  evolve,
  initialMachineState,
  type PermissionOwner,
  projectSessionState,
  type SessionMachineState,
} from './machine';

export const MODEL_CONVERSATION = 'conv-model';

export type ModelBounds = {
  maxPrompts: number;
  maxPerms: number;
  maxBg: number;
  /**
   * Background agents are direct subagent calls (the default): a new one opens agent activity,
   * and it has no session of its own. False models ACP child sessions.
   */
  backgroundStartIsForeground?: boolean;
  /** Offer a teardown (`dispose`) action, after which only late prompt answers arrive. */
  teardown?: boolean;
};
export const DEFAULT_BOUNDS: ModelBounds = { maxPrompts: 3, maxPerms: 2, maxBg: 1 };

export type ModelState = {
  m: SessionMachineState;
  inFlight: number; // provider prompt calls not yet answered (SessionCell.sendPromptInternal)
  quiesceTimer: boolean; // SessionCell.quiesceTimer armed
  submitted: number; // prompts ever created
  perms: number; // permission requests ever made
  started: string[]; // prompt ids in the order they started a turn
  removed: string[]; // prompt ids the user removed
  resolved: string[]; // permission ids answered by the user
  activated: boolean; // prepareActivation finished
  disposed: boolean; // SessionCell.dispose ran (activation torn down)
};

export type Violation = { invariant: string; detail: string };

export type Transition = {
  label: string;
  next: ModelState;
  violations: Violation[];
  sendPromptRequeued: string[]; // T5 evidence
};

export function initialModel(): ModelState {
  return {
    m: initialMachineState(MODEL_CONVERSATION),
    inFlight: 0,
    quiesceTimer: false,
    submitted: 0,
    perms: 0,
    started: [],
    removed: [],
    resolved: [],
    activated: false,
    disposed: false,
  };
}

function prompt(id: string): QueuedPrompt {
  return { id, text: id, createdAt: 0, updatedAt: 0 };
}

function permission(requestId: string): AcpPermissionRequest {
  return {
    requestId,
    toolCall: {
      kind: 'unknown-tool-call',
      id: `permission:${requestId}`,
      seq: 0,
      toolCallId: requestId,
      title: 'Permission request',
      status: 'running',
      toolKind: null,
      name: 'Permission request',
    },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  };
}

/** A mutable step: applies events/commands and drains effects like SessionCell does. */
class Step {
  s: ModelState;
  readonly requeued: string[] = [];
  private readonly queue: Effect[] = [];
  private draining = false;

  constructor(from: ModelState) {
    this.s = { ...from, started: [...from.started], removed: [...from.removed] };
    this.s.resolved = [...from.resolved];
  }

  apply(event: DomainEvent): Effect[] {
    const { state, effects } = evolve(this.s.m, event);
    this.s.m = state;
    if (event.type === 'PromptStarted') {
      this.s.inFlight += 1;
      this.s.started.push(event.prompt.id);
    }
    this.run(effects);
    return effects;
  }

  dispatch(command: Command): { ok: boolean; events: DomainEvent[] } {
    const decision = decide(this.s.m, command, { configOptionIds: [] });
    if (!isOk(decision)) return { ok: false, events: [] };
    for (const event of decision.data) this.apply(event);
    return { ok: true, events: decision.data };
  }

  private run(effects: readonly Effect[]): void {
    this.queue.push(...effects);
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) this.interpret(this.queue.shift()!);
    } finally {
      this.draining = false;
    }
  }

  private interpret(effect: Effect): void {
    switch (effect.type) {
      case 'sendPrompt': {
        // SessionCell.sendPromptInternal: dispatch Prompt synchronously.
        const result = this.dispatch({ type: 'Prompt', prompt: effect.prompt });
        if (!result.events.some((e) => e.type === 'PromptStarted')) {
          this.requeued.push(effect.prompt.id);
        }
        break;
      }
      case 'permissionResolved':
        // SessionCell restarts the quiet period of the agent's own turn.
        if (this.s.m.agentTurnActive && this.s.m.phase.kind !== 'closed') {
          this.s.quiesceTimer = true;
        }
        break;
      case 'settleAgents':
        // scope 'all' fails every running background agent → dispatchAgentsChangedIfNeeded(0).
        if (effect.scope === 'all' && this.s.m.backgroundAgentCount > 0) {
          this.apply({ type: 'AgentsChanged', runningCount: 0 });
        }
        break;
      default:
        break;
    }
  }
}

const OUTCOMES = [
  { kind: 'stopped', stopReason: 'end_turn' },
  { kind: 'stopped', stopReason: 'cancelled' },
  { kind: 'errored' },
] as const;

/** Every enabled environment / user action from `s`, mirroring the callers of SessionCell. */
export function successors(s: ModelState, bounds: ModelBounds): Transition[] {
  const out: Transition[] = [];
  const phase = s.m.phase.kind;
  const add = (label: string, act: (step: Step) => void) => {
    const step = new Step(s);
    act(step);
    out.push({
      label,
      next: step.s,
      violations: checkTransition(s, step.s, label),
      sendPromptRequeued: step.requeued,
    });
  };
  const newPromptId = `p${s.submitted}`;
  const canSubmit = s.submitted < bounds.maxPrompts;

  if (s.disposed) {
    // After teardown only the provider can still answer a prompt that was in flight; the cell
    // must ignore it (no turn end, no queue drain, no new provider call).
    if (s.inFlight > 0) {
      add('promptResult(end_turn)', (st) => {
        st.s.inFlight -= 1;
      });
    }
    return out;
  }
  if (bounds.teardown && (s.activated || phase !== 'starting')) {
    add('dispose', (st) => {
      st.s.disposed = true;
      st.s.quiesceTimer = false;
    });
  }
  if (phase === 'closed') return out; // router is invalidated before ProcessClosed; nothing follows.

  function addPermissionRequests() {
    if (s.perms >= bounds.maxPerms) return;
    const id = `r${s.perms}`;
    const request = (label: string, owner: PermissionOwner) =>
      add(`${label}(${id})`, (st) => {
        st.apply({ type: 'PermissionRequested', request: permission(id), owner });
        st.s.perms += 1;
      });
    // On the conversation's own session. While agents without a child session run, the cell
    // cannot tell whether the turn or one of them asks.
    const unattributed =
      s.m.backgroundAgentCount > 0 && bounds.backgroundStartIsForeground !== false;
    request('permissionRequest', { kind: unattributed ? 'unattributed' : 'turn' });
    // On a child session, whatever it last reported: a resumed child may ask before it
    // reports that it runs again.
    request('childPermissionRequest', { kind: 'child', sessionId: `child-${id}` });
  }
  function addChildEnds() {
    for (const { requestId, owner } of s.m.pendingPermissions) {
      if (owner.kind !== 'child') continue;
      add(`childSessionEnds(${requestId})`, (st) =>
        st.apply({ type: 'ChildSessionEnded', childSessionId: owner.sessionId })
      );
    }
  }

  // ---- activation (SessionCell.prepareActivation / beginReplay / endReplay) ----
  if (!s.activated) {
    if (phase === 'starting' && canSubmit) {
      add(`initialQueue(${newPromptId})`, (st) => {
        st.dispatch({ type: 'QueuePrompt', prompt: prompt(newPromptId) });
        st.s.submitted += 1;
      });
    }
    if (phase === 'starting') {
      add('beginReplay', (st) => st.apply({ type: 'ReplayStarted' }));
      add('sessionReady', (st) => {
        st.apply({ type: 'SessionReady' });
        st.s.activated = true;
      });
    }
    if (phase === 'replaying') {
      addPermissionRequests();
      addChildEnds();
      add('endReplay', (st) => {
        st.apply({ type: 'ReplayEnded', status: 'complete' });
        st.s.activated = true;
      });
      if (s.m.backgroundAgentCount < bounds.maxBg) {
        add('replayedBackgroundAgent', (st) =>
          st.apply({ type: 'AgentsChanged', runningCount: s.m.backgroundAgentCount + 1 })
        );
      }
    }
    add('processClosed', (st) => st.apply({ type: 'ProcessClosed', exitCode: 1 }));
    return out;
  }

  // ---- user (SessionManager → SessionCell) ----
  if (canSubmit) {
    add(`prompt(${newPromptId})`, (st) => {
      st.dispatch({ type: 'Prompt', prompt: prompt(newPromptId) });
      st.s.submitted += 1;
    });
    add(`promptQueuePlacement(${newPromptId})`, (st) => {
      const m = st.s.m;
      const generating =
        m.phase.kind === 'working' ||
        m.phase.kind === 'cancelling' ||
        m.agentTurnActive ||
        m.backgroundAgentCount > 0;
      if (m.phase.kind !== 'ready' || generating || m.queuedPrompts.length > 0) {
        st.dispatch({ type: 'QueuePrompt', prompt: prompt(newPromptId) });
      } else {
        st.dispatch({ type: 'Prompt', prompt: prompt(newPromptId) });
      }
      st.s.submitted += 1;
    });
  }
  add('cancel', (st) => {
    // SessionCell.cancel closes the agent's own turn and clears its quiesce timer.
    if (st.s.m.agentTurnActive) st.s.quiesceTimer = false;
    st.dispatch({ type: 'Cancel' });
  });
  for (const queued of s.m.queuedPrompts) {
    add(`remove(${queued.id})`, (st) => {
      if (st.dispatch({ type: 'RemoveQueuedPrompt', id: queued.id }).ok) {
        st.s.removed.push(queued.id);
      }
    });
    add(`edit(${queued.id})`, (st) =>
      st.dispatch({
        type: 'EditQueuedPrompt',
        id: queued.id,
        input: { text: queued.id },
        updatedAt: 1,
      })
    );
  }
  if (s.m.queuedPrompts.length >= 2) {
    const ids = s.m.queuedPrompts.map((p) => p.id);
    add(`reorder(${[...ids].reverse().join(',')})`, (st) =>
      st.dispatch({ type: 'ReorderQueue', ids: [...ids].reverse() })
    );
  }
  for (const pending of s.m.pendingPermissions) {
    add(`resolvePermission(${pending.requestId})`, (st) => {
      if (
        st.dispatch({ type: 'ResolvePermission', requestId: pending.requestId, optionId: 'allow' })
          .ok
      ) {
        st.s.resolved.push(pending.requestId);
      }
    });
  }

  // ---- provider ----
  if (s.inFlight > 0) {
    for (const outcome of OUTCOMES) {
      add(`promptResult(${outcome.kind === 'errored' ? 'error' : outcome.stopReason})`, (st) => {
        st.s.inFlight -= 1;
        st.apply({ type: 'TurnEnded', outcome });
      });
    }
  }
  if (phase === 'ready') {
    add('idleAgentMessage', (st) => {
      st.apply({ type: 'AgentActivity', active: true });
      st.s.quiesceTimer = true;
    });
  }
  if (s.quiesceTimer) {
    add('quiesceTimer', (st) => {
      st.s.quiesceTimer = false;
      if (st.s.m.agentTurnActive) st.apply({ type: 'AgentActivity', active: false });
    });
  }
  // SessionCell.canAcceptTranscriptEvent drops a new subagent call while cancelling.
  if (s.m.backgroundAgentCount < bounds.maxBg && (phase === 'ready' || phase === 'working')) {
    add('backgroundAgentStarts', (st) => {
      if (st.s.m.phase.kind === 'ready' && bounds.backgroundStartIsForeground !== false) {
        // A new top-level subagent call advances the foreground (routeEvent: start, no owner).
        st.apply({ type: 'AgentActivity', active: true });
        st.s.quiesceTimer = true;
      }
      st.apply({ type: 'AgentsChanged', runningCount: s.m.backgroundAgentCount + 1 });
    });
  }
  if (s.m.backgroundAgentCount > 0) {
    add('backgroundAgentFinishes', (st) =>
      st.apply({ type: 'AgentsChanged', runningCount: s.m.backgroundAgentCount - 1 })
    );
  }
  // A request can arrive at any time, also after the turn that made it has ended.
  addPermissionRequests();
  addChildEnds();
  add('processClosed', (st) => {
    st.s.quiesceTimer = false; // SessionCell.processClosed clears the timer
    st.apply({ type: 'ProcessClosed', exitCode: 1 });
  });
  return out;
}

function checkTransition(before: ModelState, after: ModelState, label: string): Violation[] {
  const v: Violation[] = [];
  if (before.m.phase.kind === 'closed' && after.m.phase.kind !== 'closed') {
    v.push({ invariant: 'T1-closed-absorbing', detail: label });
  }
  if (after.m.nextTurnIndex < before.m.nextTurnIndex) {
    v.push({ invariant: 'T2-turn-index-monotone', detail: label });
  }
  const turnBefore = activeId(before.m);
  const turnAfter = activeId(after.m);
  if (turnAfter !== null && turnAfter !== turnBefore) {
    // A newly opened turn takes the next unused index.
    if (turnAfter !== makeTurnId(MODEL_CONVERSATION, after.m.nextTurnIndex - 1)) {
      v.push({ invariant: 'T2-fresh-turn-id', detail: `${label}: ${turnAfter}` });
    }
  }
  // QO: prompts leave the queue from the head, in queue order, and nothing overtakes a queued
  // prompt; only the user's reorder changes the order.
  if (!label.startsWith('reorder(')) {
    const removedNow = new Set(after.removed.slice(before.removed.length));
    const was = before.m.queuedPrompts.map((p) => p.id).filter((id) => !removedNow.has(id));
    const wasSet = new Set(was);
    const startedNow = after.started.slice(before.started.length).filter((id) => wasSet.has(id));
    const queuedNow = after.m.queuedPrompts.map((p) => p.id);
    const kept = queuedNow.filter((id) => wasSet.has(id));
    const added = queuedNow.filter((id) => !wasSet.has(id));
    if (
      JSON.stringify([...startedNow, ...kept]) !== JSON.stringify(was) ||
      JSON.stringify(queuedNow) !== JSON.stringify([...kept, ...added])
    ) {
      v.push({
        invariant: 'QO-queue-order',
        detail: `${label}: ${JSON.stringify({ was, startedNow, queuedNow })}`,
      });
    }
  }
  const resolvedTwice = after.resolved.filter((id, i) => after.resolved.indexOf(id) !== i);
  if (resolvedTwice.length > 0) {
    v.push({ invariant: 'T8-permission-answered-once', detail: label });
  }
  return v;
}

function activeId(m: SessionMachineState): string | null {
  const p = m.phase;
  return p.kind === 'replaying' || p.kind === 'working' || p.kind === 'cancelling'
    ? p.turn.id
    : null;
}

/** State invariants. Returns the names of those that are false in `s`. */
export function checkState(s: ModelState): Violation[] {
  const v: Violation[] = [];
  const m = s.m;
  const phase = m.phase.kind;
  const ids = m.queuedPrompts.map((p) => p.id);
  if (new Set(ids).size !== ids.length) v.push({ invariant: 'T4-queue-ids-unique', detail: '' });
  // Conservation: every submitted prompt is queued, started or removed, exactly once.
  const all = [...ids, ...s.started, ...s.removed].sort();
  const expected = Array.from({ length: s.submitted }, (_, i) => `p${i}`).sort();
  if (JSON.stringify(all) !== JSON.stringify(expected)) {
    v.push({ invariant: 'T4-prompt-conservation', detail: JSON.stringify({ all, expected }) });
  }
  // At most one turn in flight, and a turn is in flight exactly while working/cancelling.
  if (s.inFlight > 1) v.push({ invariant: 'T3-one-turn-in-flight', detail: `${s.inFlight}` });
  if (
    !s.disposed &&
    phase !== 'closed' &&
    (s.inFlight === 1) !== (phase === 'working' || phase === 'cancelling')
  ) {
    v.push({ invariant: 'T3-in-flight-iff-working', detail: `${phase}/${s.inFlight}` });
  }
  const idle = phase === 'ready' && !m.agentTurnActive && m.backgroundAgentCount === 0;
  if (idle && m.queuedPrompts.length > 0) {
    v.push({ invariant: 'T6-no-stuck-queue', detail: ids.join(',') });
  }
  // ...and an agent turn that holds the queue always has something that ends it: the quiet
  // timer, or the answer to a request somebody may still wait for. A request of the
  // conversation's own session whose possible background askers are gone is not one: only the
  // turn would be left, and nothing tells that it asked.
  const awaited = m.pendingPermissions.some(
    (p) => p.owner.kind !== 'unattributed' || m.backgroundAgentCount > 0
  );
  if (
    phase === 'ready' &&
    m.agentTurnActive &&
    m.queuedPrompts.length > 0 &&
    !s.quiesceTimer &&
    !awaited
  ) {
    v.push({ invariant: 'T6-agent-turn-ends', detail: ids.join(',') });
  }
  if (
    m.pendingPermissions.length > 0 &&
    !(
      phase === 'replaying' ||
      phase === 'working' ||
      phase === 'cancelling' ||
      m.agentTurnActive ||
      m.backgroundAgentCount > 0
    )
  ) {
    v.push({ invariant: 'T7-permission-within-activity', detail: phase });
  }
  if (phase === 'closed' && m.pendingPermissions.length > 0) {
    v.push({ invariant: 'T9-closed-no-pending-permission', detail: '' });
  }
  if (m.agentTurnActive && phase !== 'ready') {
    v.push({ invariant: 'T10-agent-turn-only-when-ready', detail: phase });
  }
  if (phase === 'closed') {
    const { isGenerating, canCancel } = projectSessionState(m);
    if (m.agentTurnActive || m.backgroundAgentCount !== 0 || isGenerating || canCancel) {
      v.push({ invariant: 'T11-closed-idle', detail: '' });
    }
  }
  return v;
}

function key(s: ModelState): string {
  const { nextTurnIndex: _n, conversationId: _c, phase, ...rest } = s.m;
  return JSON.stringify({
    phase: phase.kind,
    rest: { ...rest, queuedPrompts: rest.queuedPrompts.map((p) => p.id) },
    pending: s.m.pendingPermissions.map((p) => p.requestId),
    inFlight: s.inFlight,
    quiesceTimer: s.quiesceTimer,
    submitted: s.submitted,
    perms: s.perms,
    started: s.started,
    removed: s.removed,
    resolved: s.resolved,
    activated: s.activated,
    disposed: s.disposed,
  });
}

export type ExplorationResult = {
  states: number;
  transitions: number;
  /** First (shortest) trace reaching a violation of each invariant. */
  counterexamples: Map<string, string[]>;
};

export function explore(
  bounds: ModelBounds = DEFAULT_BOUNDS,
  extraTransitionCheck?: (t: Transition) => Violation[]
): ExplorationResult {
  const start = initialModel();
  const seen = new Map<string, string[]>([[key(start), []]]);
  const frontier: Array<{ s: ModelState; trace: string[] }> = [{ s: start, trace: [] }];
  const counterexamples = new Map<string, string[]>();
  let transitions = 0;
  const record = (vs: Violation[], trace: string[]) => {
    for (const violation of vs) {
      if (!counterexamples.has(violation.invariant)) {
        counterexamples.set(violation.invariant, trace);
      }
    }
  };
  record(checkState(start), []);
  while (frontier.length > 0) {
    const { s, trace } = frontier.shift()!;
    for (const t of successors(s, bounds)) {
      transitions += 1;
      const nextTrace = [...trace, t.label];
      record(t.violations, nextTrace);
      if (t.sendPromptRequeued.length > 0) {
        const where = s.activated ? 'T5-sent-prompt-starts' : 'T5-sent-prompt-starts(activation)';
        record([{ invariant: where, detail: '' }], nextTrace);
      }
      if (extraTransitionCheck) record(extraTransitionCheck(t), nextTrace);
      const k = key(t.next);
      if (seen.has(k)) continue;
      seen.set(k, nextTrace);
      record(checkState(t.next), nextTrace);
      frontier.push({ s: t.next, trace: nextTrace });
    }
  }
  return { states: seen.size, transitions, counterexamples };
}
