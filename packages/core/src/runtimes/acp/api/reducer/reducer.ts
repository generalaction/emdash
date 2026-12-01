import type { SessionUpdate } from '@agentclientprotocol/sdk';
/**
 * Pure parser state reducer.
 *
 * State is now composite — it holds the transcript slice (committed turns +
 * active turn) and the session slices (config, usage, title) side by side.
 * A single reduce() call routes each NormalizedEvent to the appropriate slice:
 *
 *   content and new foreground calls → turn/segment boundaries + item fold.
 *   async tool/plan updates → their owner, without foreground side effects.
 *
 *   session kinds (config / commands / usage / title)
 *     → slice update, no turn boundary side-effect.
 *
 *   ignored → no-op on all slices.
 *
 *   turn_end / replay_end → finalize + commit the active transcript turn.
 *
 * Turn boundary rules (transcript only):
 *   OPEN (implicit):  a new user message (new item id) → close active + open.
 *   OPEN (lazy):      agent content with no active turn → open.
 *   CLOSE (explicit): 'turn_end' / 'replay_end' input → closeActive.
 *   CLOSE (implicit): next new user message while a turn is active → closeActive + open.
 */
import type { AgentState, AgentStatus } from '../models/agents';
import { providerConfigOptionSchema } from '../models/config';
import type { SessionCommand, SessionConfigState, SessionUsage } from '../models/config';
import { initialSessionConfigState } from '../models/config';
import { SESSION_PLAN_ID, type PlanState } from '../models/plan';
import type {
  SubagentOutcome,
  TranscriptItem,
  TranscriptSubagent,
  ToolNode,
  TranscriptTurnInitiator,
  TranscriptTurnOutcome,
  TranscriptTurn,
} from '../models/turns';
import {
  closeContent,
  initialSegment,
  materializeContent,
  type SegmentState,
} from './content-stream';
import { decodeSessionUpdate } from './decode';
import { isToolEvent, routeEvent, type ToolEvent, type ToolOwner } from './event-routing';
import { makeMessageId, makeTurnId } from './ids';
import { foldItem, finalizeItems, type FoldEvent } from './item-fold';
import type { EnrichHook, NormalizedEvent } from './normalized-event';

// The invariant check below reads NODE_ENV, which bundlers statically replace
// in browser builds; the structural declaration keeps this isomorphic reducer
// free of node ambient types.
declare const process: { env: { NODE_ENV?: string } };

export interface TranscriptSlice {
  committed: TranscriptTurn[];
  active: TranscriptTurn | null;
}

interface SubagentRowOwner {
  row: TranscriptSubagent;
  turnSeq: number;
}

export interface ParserState {
  transcript: TranscriptSlice;
  config: SessionConfigState;
  usage: SessionUsage | null;
  title: string | null;
  segment: SegmentState;
  agents: AgentState[];
  plan: PlanState | null;
  toolOwners: ReadonlyMap<string, ToolOwner>;
  subagentRows: ReadonlyMap<string, SubagentRowOwner>;
  runningSubagents: ReadonlySet<string>;
  prunedTools: ReadonlySet<string>;
  prunedSubagents: ReadonlySet<string>;
  pendingTools: readonly ToolEvent[];
  planTurnId: string | null;
  historyRevision: number;
  /** Between `replay_start` and `replay_end`. */
  replaying: boolean;
  /** Children announced in this replay that have not reported a state since. */
  replayUnstated: ReadonlySet<string>;
}

export type ReducerInput =
  | { kind: 'update'; update: SessionUpdate; at: number }
  | { kind: 'event'; event: NormalizedEvent; at: number }
  | { kind: 'replay_start'; at: number }
  | { kind: 'replay_end'; at: number }
  | { kind: 'turn_end'; at: number; outcome?: TranscriptTurnOutcome };

export interface ReducerDeps {
  conversationId: string;
  enrich?: EnrichHook;
  /**
   * The ACP session this transcript belongs to. Messages directed to it (ACP
   * `session_message`) render as user messages, messages it sent as assistant messages.
   * Without it, directed messages are not part of the transcript.
   */
  sessionId?: string;
  /** Maximum committed turns kept in history; oldest committed turns are dropped beyond this. */
  maxCommittedTurns?: number;
}

export function initialState(): ParserState {
  return {
    transcript: { committed: [], active: null },
    config: initialSessionConfigState,
    usage: null,
    title: null,
    segment: initialSegment(),
    agents: [],
    plan: null,
    toolOwners: new Map(),
    subagentRows: new Map(),
    runningSubagents: new Set(),
    prunedTools: new Set(),
    prunedSubagents: new Set(),
    pendingTools: [],
    planTurnId: null,
    historyRevision: 0,
    replaying: false,
    replayUnstated: new Set(),
  };
}

function nextTurnSeq(t: TranscriptSlice): number {
  return t.committed.at(-1)?.seq !== undefined ? t.committed.at(-1)!.seq + 1 : 0;
}

function openTurn(
  t: TranscriptSlice,
  deps: ReducerDeps,
  initiator: TranscriptTurnInitiator
): TranscriptSlice {
  const seq = nextTurnSeq(t);
  const id = makeTurnId(deps.conversationId, seq);
  const turn: TranscriptTurn = { id, seq, initiator, items: [] };
  return { ...t, active: turn };
}

/**
 * Finalize and commit the active turn to history.
 * No-op when there is no active turn.
 */
export function closeActive(
  t: TranscriptSlice,
  at: number,
  outcome?: TranscriptTurnOutcome
): TranscriptSlice {
  if (!t.active) return t;
  const committed: TranscriptTurn = {
    ...t.active,
    items: finalizeItems(t.active.items, at),
    ...(outcome !== undefined ? { outcome } : {}),
  };
  return { committed: [...t.committed, committed], active: null };
}

/**
 * Returns true when the incoming user message represents a NEW turn open.
 * Uses the CURRENT active turn's id — not a tentative next-turn id — so the
 * lookup matches the items already stored in the turn.
 */
export function isNewUserMessage(
  active: TranscriptTurn | null,
  event: Extract<NormalizedEvent, { kind: 'message' }>,
  segment: SegmentState
): boolean {
  if (!active) return true;
  if (event.messageId === null) {
    if (segment.open?.kind === 'user') return false;
    return active.items.some((it) => it.kind !== 'message' || it.role !== 'user');
  }
  const id = makeMessageId(active.id, event.messageId, 'user');
  return !active.items.some((it) => it.kind === 'message' && it.id === id);
}

function materializeEvent(
  turn: TranscriptTurn,
  segment: SegmentState,
  event: NormalizedEvent,
  foreground: boolean,
  at: number
): { turn: TranscriptTurn; segment: SegmentState; event: FoldEvent } {
  if (event.kind === 'message' || event.kind === 'thinking') {
    return materializeContent(turn, segment, event, at);
  }
  const content = foreground ? closeContent(turn, segment, at) : { turn, segment };
  return { ...content, event };
}

function toAgentStatus(
  status: Extract<NormalizedEvent, { kind: 'subagent' }>['status']
): AgentStatus {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'pending':
    case 'in_progress':
    case null:
      return 'running';
  }
}

function updateAgentSlice(
  agents: AgentState[],
  event: NormalizedEvent,
  launchTurnId: string | null,
  at: number
): AgentState[] {
  if (event.kind !== 'subagent' && event.kind !== 'subagent_update') return agents;

  const idx = agents.findIndex(
    (agent) => agent.agentId === event.agentId || agent.toolCallId === event.toolCallId
  );
  const existing = idx >= 0 ? agents[idx] : undefined;
  const agentId = event.agentId ?? existing?.agentId ?? event.toolCallId;
  if (!agentId) return agents;
  const toolCallId = event.toolCallId ?? existing?.toolCallId ?? agentId;
  const status = event.status === null && existing ? existing.status : toAgentStatus(event.status);
  const completedAt =
    status === 'completed' || status === 'failed'
      ? { completedAt: at }
      : idx >= 0
        ? agents[idx].completedAt !== undefined
          ? { completedAt: agents[idx].completedAt }
          : {}
        : {};

  if (event.kind === 'subagent') {
    const next: AgentState = {
      ...(idx >= 0 ? agents[idx] : {}),
      agentId,
      toolCallId,
      launchTurnId: existing?.launchTurnId ?? launchTurnId,
      name: event.title,
      status,
      startedAt: idx >= 0 ? agents[idx].startedAt : at,
      ...(event.background !== undefined ? { background: event.background } : {}),
      ...(event.outputFile !== undefined ? { outputFile: event.outputFile } : {}),
      ...completedAt,
    };
    return idx >= 0 ? agents.map((agent, i) => (i === idx ? next : agent)) : [...agents, next];
  }

  const next: AgentState = {
    ...(idx >= 0
      ? agents[idx]
      : {
          agentId,
          toolCallId,
          launchTurnId,
          name: agentId,
          startedAt: at,
        }),
    agentId,
    toolCallId,
    status,
    ...(event.summary !== undefined ? { summary: event.summary } : {}),
    ...(event.outputFile !== undefined ? { outputFile: event.outputFile } : {}),
    ...completedAt,
  };
  return idx >= 0 ? agents.map((agent, i) => (i === idx ? next : agent)) : [...agents, next];
}

type SubagentSessionEvent = Extract<NormalizedEvent, { kind: 'subagent_session' }>;

/** A directed message as seen from `sessionId`: received ones are user turns, sent ones replies. */
function directedMessage(
  event: Extract<NormalizedEvent, { kind: 'session_message' }>,
  sessionId: string | undefined
): Extract<NormalizedEvent, { kind: 'message' }> | null {
  if (!sessionId) return null;
  const role =
    event.recipientSessionId === sessionId
      ? 'user'
      : event.senderSessionId === sessionId
        ? 'assistant'
        : null;
  if (!role) return null;
  return {
    kind: 'message',
    role,
    messageId: `session-message:${event.messageId}`,
    text: event.text,
  };
}

/**
 * The outcome of a run that went idle. Without a stop reason the agent is not saying how it
 * ended (adapters report a child they found dead after a reload this way), so there is none.
 */
function subagentOutcome(stopReason: string | null | undefined): SubagentOutcome | undefined {
  switch (stopReason) {
    case undefined:
    case null:
      return undefined;
    case 'end_turn':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'failed';
  }
}

function patchSubagent(
  item: TranscriptSubagent,
  event: SubagentSessionEvent,
  at: number,
  replaying = false
): TranscriptSubagent {
  let next = item;
  const set = <K extends keyof TranscriptSubagent>(key: K, value: TranscriptSubagent[K]) => {
    if (next[key] === value) return;
    next = { ...next, [key]: value };
  };
  const clear = (key: 'title' | 'description' | 'outcome' | 'endedAt' | 'replayed') => {
    if (!(key in next)) return;
    const { [key]: _removed, ...rest } = next;
    next = rest as TranscriptSubagent;
  };
  if (event.title !== undefined) {
    if (event.title === null) clear('title');
    else set('title', event.title);
  }
  if (event.description !== undefined) {
    if (event.description === null) clear('description');
    else set('description', event.description);
  }
  // `null` clears the current activity without asserting that the child is idle.
  if (event.state !== undefined) {
    const state = event.state ?? 'unknown';
    set('state', state);
    if (state === 'idle') {
      const outcome = subagentOutcome(event.stopReason);
      if (outcome) set('outcome', outcome);
      else clear('outcome');
      if (item.state !== 'idle' || next.endedAt === undefined) set('endedAt', at);
    } else if (state === 'running' || state === 'requires_action') {
      // A later run of a reusable child: its time counts from this run, not the first one,
      // and a live run has real times even when the child was first seen in a replay.
      if (next.endedAt !== undefined) {
        set('startedAt', at);
        if (!replaying) clear('replayed');
      }
      clear('outcome');
      clear('endedAt');
    }
  }
  return next;
}

function maxItemSeq(items: ReadonlyArray<TranscriptItem | ToolNode>): number {
  let max = -1;
  for (const item of items) {
    max = Math.max(max, item.seq);
    if ('children' in item && item.children?.length) max = Math.max(max, maxItemSeq(item.children));
  }
  return max;
}

/**
 * Announce or patch the subagent item for `event.sessionId`. The first announcement places
 * it in the active turn (or the latest turn, for a child announced between turns); later
 * updates patch it wherever it is.
 */
function upsertSubagent(
  t: TranscriptSlice,
  subagentRows: ReadonlyMap<string, SubagentRowOwner>,
  event: SubagentSessionEvent,
  at: number,
  deps: ReducerDeps,
  replaying: boolean
): { transcript: TranscriptSlice; subagentRows: ReadonlyMap<string, SubagentRowOwner> } {
  const existing = subagentRows.get(event.sessionId);
  if (existing) {
    const { row, turnSeq } = existing;
    const next = patchSubagent(row, event, at, replaying);
    if (next === row) return { transcript: t, subagentRows };
    const active = t.active?.seq === turnSeq ? t.active : null;
    const index = turnSeq - (t.committed[0]?.seq ?? 0);
    const turn = active ?? t.committed[index];
    const updated = {
      ...turn,
      items: turn.items.map((item) => (item.id === row.id ? next : item)),
    };
    const transcript = { ...t };
    if (active) {
      transcript.active = updated;
    } else {
      transcript.committed = t.committed.slice();
      transcript.committed[index] = updated;
    }
    return {
      transcript,
      subagentRows: new Map(subagentRows).set(event.sessionId, { row: next, turnSeq }),
    };
  }

  const owner: TranscriptTurn = t.active ??
    t.committed.at(-1) ?? {
      id: makeTurnId(deps.conversationId, 0),
      seq: 0,
      initiator: 'agent',
      items: [],
    };
  const announced = patchSubagent(
    {
      kind: 'subagent-session',
      id: `${owner.id}:subagent:${event.sessionId}`,
      seq: maxItemSeq(owner.items) + 1,
      sessionId: event.sessionId,
      state: 'running',
      startedAt: at,
      ...(replaying ? { replayed: true as const } : {}),
    },
    // The announcement itself means the child exists; an omitted state stays `running`.
    { ...event, state: event.state === undefined ? 'running' : event.state },
    at
  );
  const turn = { ...owner, items: [...owner.items, announced] };
  const nextRows = new Map(subagentRows).set(event.sessionId, {
    row: announced,
    turnSeq: turn.seq,
  });
  if (t.active) return { transcript: { ...t, active: turn }, subagentRows: nextRows };
  return {
    transcript: { committed: [...t.committed.slice(0, -1), turn], active: null },
    subagentRows: nextRows,
  };
}

/**
 * Children count as background agents while they run: the parent session keeps working
 * until each child it started has gone idle.
 */
function updateSubagentAgent(
  agents: AgentState[],
  event: SubagentSessionEvent,
  at: number
): AgentState[] {
  const idx = agents.findIndex((agent) => agent.agentId === event.sessionId);
  const existing = idx >= 0 ? agents[idx] : undefined;
  const name = event.title ?? existing?.name ?? event.sessionId;
  let status: AgentStatus = existing?.status ?? 'running';
  if (event.state === 'running' || event.state === 'requires_action') status = 'running';
  if (event.state === 'idle') {
    status = subagentOutcome(event.stopReason) === 'completed' ? 'completed' : 'failed';
  }
  const next: AgentState = {
    agentId: event.sessionId,
    toolCallId: existing?.toolCallId ?? event.sessionId,
    launchTurnId: existing?.launchTurnId ?? null,
    name,
    status,
    startedAt: existing?.startedAt ?? at,
    background: true,
    ...(status === 'running'
      ? {}
      : { completedAt: existing?.status === status ? (existing.completedAt ?? at) : at }),
  };
  if (
    existing &&
    existing.name === next.name &&
    existing.status === next.status &&
    existing.completedAt === next.completedAt &&
    existing.background === true
  ) {
    return agents;
  }
  return idx >= 0 ? agents.map((agent, i) => (i === idx ? next : agent)) : [...agents, next];
}

/**
 * Some agents announce a child again in a replay without its state and send nothing more
 * when its run was cut off (the process is gone). Such a child is not running any more.
 */
function trackReplayState(s: ParserState, event: SubagentSessionEvent): ReadonlySet<string> {
  if (!s.replaying) return s.replayUnstated;
  const stated = event.state !== undefined && event.state !== null;
  if (stated) {
    if (!s.replayUnstated.has(event.sessionId)) return s.replayUnstated;
    const next = new Set(s.replayUnstated);
    next.delete(event.sessionId);
    return next;
  }
  const announced = s.agents.some((agent) => agent.agentId === event.sessionId);
  if (announced) return s.replayUnstated;
  return new Set(s.replayUnstated).add(event.sessionId);
}

/** Ends the run of each child the replay announced without a state ever following. */
function settleUnstatedChildren(s: ParserState, at: number, deps: ReducerDeps): ParserState {
  let next = s;
  for (const sessionId of s.replayUnstated) {
    const agent = next.agents.find((candidate) => candidate.agentId === sessionId);
    if (agent?.status !== 'running') continue;
    next = reduce(
      next,
      {
        kind: 'event',
        at,
        event: { kind: 'subagent_session', sessionId, state: 'idle', stopReason: 'cancelled' },
      },
      deps
    );
  }
  return next;
}

function updatePlanSlice(
  plan: PlanState | null,
  event: NormalizedEvent,
  at: number
): PlanState | null {
  if (event.kind !== 'plan') return plan;
  return {
    id: SESSION_PLAN_ID,
    entries: event.entries.map((entry, index) => ({
      id: `${SESSION_PLAN_ID}:entry:${index}`,
      ...entry,
    })),
    updatedAt: at,
  };
}

function assertTurnInvariants(turn: TranscriptTurn): void {
  const ids = new Set<string>();
  const assertSortedSiblings = (items: TranscriptItem[] | ToolNode[]): void => {
    let previousSeq = -1;
    const siblingSeqs = new Set<number>();
    for (const item of items) {
      if (item.seq < previousSeq) {
        throw new Error(
          'AcpTranscriptParser invariant failed: sibling items are not sorted by seq'
        );
      }
      previousSeq = item.seq;
      if (siblingSeqs.has(item.seq)) {
        throw new Error(
          `AcpTranscriptParser invariant failed: duplicate sibling seq '${item.seq}'`
        );
      }
      siblingSeqs.add(item.seq);
    }
  };
  const visit = (item: TranscriptItem | ToolNode): void => {
    if (ids.has(item.id)) {
      throw new Error(`AcpTranscriptParser invariant failed: duplicate item id '${item.id}'`);
    }
    ids.add(item.id);
    if ('children' in item && item.children?.length) {
      assertSortedSiblings(item.children);
      for (const child of item.children) visit(child);
    }
  };

  let openThinking = 0;
  assertSortedSiblings(turn.items);
  for (const item of turn.items) {
    visit(item);
    if (item.kind === 'thinking' && item.status === 'thinking') openThinking += 1;
  }
  if (openThinking > 1) {
    throw new Error('AcpTranscriptParser invariant failed: multiple open thinking rows');
  }
}

function assertTranscriptInvariants(transcript: TranscriptSlice): void {
  if (process.env.NODE_ENV === 'production') return;
  let previousTurnSeq = -1;
  for (const turn of transcript.committed) {
    if (turn.seq <= previousTurnSeq) {
      throw new Error(
        'AcpTranscriptParser invariant failed: committed turns are not sorted by seq'
      );
    }
    previousTurnSeq = turn.seq;
  }
  if (transcript.active && transcript.active.seq <= previousTurnSeq) {
    throw new Error('AcpTranscriptParser invariant failed: active turn seq is not after history');
  }
  for (const turn of transcript.committed) assertTurnInvariants(turn);
  if (transcript.active) assertTurnInvariants(transcript.active);
}

function capCommittedTurns(s: ParserState, maxCommittedTurns: number | undefined): ParserState {
  if (maxCommittedTurns === undefined || s.transcript.committed.length <= maxCommittedTurns) {
    return s;
  }
  const dropCount = s.transcript.committed.length - maxCommittedTurns;
  const dropped = s.transcript.committed.slice(0, dropCount);
  const droppedIds = new Set(dropped.map((turn) => turn.id));
  const committed = s.transcript.committed.slice(dropCount);

  const droppedTools: string[] = [];
  let toolOwners: Map<string, ToolOwner> | undefined;
  for (const [toolId, owner] of s.toolOwners) {
    if (!droppedIds.has(owner.turnId)) continue;
    toolOwners ??= new Map(s.toolOwners);
    toolOwners.delete(toolId);
    droppedTools.push(toolId);
  }

  const droppedSubagents: string[] = [];
  let subagentRows: Map<string, SubagentRowOwner> | undefined;
  for (const turn of dropped) {
    for (const item of turn.items) {
      if (item.kind !== 'subagent-session') continue;
      subagentRows ??= new Map(s.subagentRows);
      subagentRows.delete(item.sessionId);
      droppedSubagents.push(item.sessionId);
    }
  }

  const droppedSubagentIds = new Set(droppedSubagents);
  const agents = s.agents.filter(
    (agent) =>
      agent.status === 'running' ||
      (!droppedSubagentIds.has(agent.agentId) &&
        (agent.launchTurnId === null || !droppedIds.has(agent.launchTurnId)))
  );
  const planTurnId = s.planTurnId !== null && droppedIds.has(s.planTurnId) ? null : s.planTurnId;
  return {
    ...s,
    transcript: { ...s.transcript, committed },
    agents,
    toolOwners: toolOwners ?? s.toolOwners,
    subagentRows: subagentRows ?? s.subagentRows,
    prunedTools: rememberPrunedIds(s.prunedTools, droppedTools),
    prunedSubagents: rememberPrunedIds(s.prunedSubagents, droppedSubagents),
    planTurnId,
  };
}

/** Ignore trailing updates to recently trimmed items without retaining their contents. */
function rememberPrunedIds(previous: ReadonlySet<string>, ids: string[]): ReadonlySet<string> {
  if (ids.length === 0) return previous;
  const next = new Set(previous);
  for (const id of ids) {
    next.delete(id);
    next.add(id);
    if (next.size > 512) next.delete(next.values().next().value!);
  }
  return next;
}

/**
 * Pure reducer: (ParserState, ReducerInput, ReducerDeps) → ParserState.
 * All state changes return a new ParserState; no mutation occurs.
 */
export function reduce(s: ParserState, input: ReducerInput, deps: ReducerDeps): ParserState {
  const next = capCommittedTurns(reduceInput(s, input, deps), deps.maxCommittedTurns);
  if (input.kind === 'replay_start') return next;
  return next.transcript.committed === s.transcript.committed
    ? next
    : { ...next, historyRevision: s.historyRevision + 1 };
}

function isToolUpdate(event: NormalizedEvent): boolean {
  return event.kind === 'tool_update' || ('operation' in event && event.operation === 'update');
}

/** An agent can outlive its launch turn, then settle independently of the transcript. */
function releaseDetachedAgent(
  s: ParserState,
  event: Extract<NormalizedEvent, { kind: 'subagent' | 'subagent_update' }>
): ParserState {
  if (event.status !== 'completed' && event.status !== 'failed') return s;
  const agents = s.agents.filter(
    (agent) =>
      (agent.agentId !== event.agentId && agent.toolCallId !== event.toolCallId) ||
      s.toolOwners.has(agent.toolCallId) ||
      s.subagentRows.has(agent.agentId) ||
      s.runningSubagents.has(agent.agentId)
  );
  return agents.length === s.agents.length ? s : { ...s, agents };
}

function reduceInput(s: ParserState, input: ReducerInput, deps: ReducerDeps): ParserState {
  if (input.kind === 'replay_start') {
    return { ...initialState(), replaying: true };
  }

  if (input.kind === 'replay_end') {
    const settled = settleUnstatedChildren(s, input.at, deps);
    const transcript = closeActive(settled.transcript, input.at);
    const done = { segment: initialSegment(), replaying: false, replayUnstated: new Set<string>() };
    return transcript === settled.transcript
      ? { ...settled, ...done }
      : { ...settled, transcript, ...done };
  }

  if (input.kind === 'turn_end') {
    const transcript = closeActive(s.transcript, input.at, input.outcome);
    return transcript === s.transcript
      ? { ...s, segment: initialSegment() }
      : { ...s, transcript, segment: initialSegment() };
  }

  let event =
    input.kind === 'event'
      ? input.event
      : deps.enrich
        ? deps.enrich(decodeSessionUpdate(input.update), input.update, {
            scope: deps.conversationId,
          })
        : decodeSessionUpdate(input.update);

  if (event.kind === 'session_message') {
    const message = directedMessage(event, deps.sessionId);
    if (!message) return s;
    event = message;
  }

  const historyTrimmed = (s.transcript.committed[0]?.seq ?? 0) > 0;
  switch (event.kind) {
    case 'notification': {
      const { active, committed } = s.transcript;
      const owner = active ??
        committed.at(-1) ?? {
          id: makeTurnId(deps.conversationId, 0),
          seq: 0,
          initiator: 'agent' as const,
          items: [],
        };
      const turn = { ...owner, items: foldItem(owner.items, event, owner.id, input.at) };
      const transcript = active
        ? { committed, active: turn }
        : { committed: [...committed.slice(0, -1), turn], active: null };
      assertTranscriptInvariants(transcript);
      return { ...s, transcript };
    }
    case 'config': {
      const options = event.options.flatMap((option) => {
        const parsed = providerConfigOptionSchema.safeParse(option);
        return parsed.success ? [parsed.data] : [];
      });
      return { ...s, config: { ...s.config, options } };
    }
    case 'commands': {
      const availableCommands = event.commands.map((c) => {
        const raw = c as unknown as {
          name: string;
          description: string;
          input?: { hint?: string };
        };
        const cmd: SessionCommand = {
          name: raw.name,
          description: raw.description,
          source: 'provider-command',
        };
        if (raw.input?.hint) cmd.inputHint = raw.input.hint;
        return cmd;
      });
      return { ...s, config: { ...s.config, availableCommands } };
    }
    case 'usage':
      return { ...s, usage: event.usage };
    case 'title':
      return { ...s, title: event.title };
    case 'mcp_startup_failure':
    case 'ignored':
      return s;
    case 'subagent_session': {
      // An agent that also reports the child as a launch tool call (its `agentId`) keeps
      // that row; the announcement then only settles it.
      const launchedBy = s.agents.find(
        (agent) => agent.agentId === event.sessionId && s.toolOwners.has(agent.toolCallId)
      );
      const startsRun = event.state === 'running' || event.state === 'requires_action';
      const withoutRow =
        !s.subagentRows.has(event.sessionId) &&
        (s.prunedSubagents.has(event.sessionId) || s.runningSubagents.has(event.sessionId));
      if (withoutRow && !startsRun && !s.runningSubagents.has(event.sessionId)) return s;
      const skipRow = launchedBy || (withoutRow && !startsRun);
      const { transcript, subagentRows } = skipRow
        ? s
        : upsertSubagent(s.transcript, s.subagentRows, event, input.at, deps, s.replaying);
      let agents = updateSubagentAgent(s.agents, event, input.at);
      let runningSubagents = s.runningSubagents;
      const running =
        startsRun ||
        (event.state !== 'idle' &&
          (runningSubagents.has(event.sessionId) ||
            (!withoutRow &&
              event.state === undefined &&
              (subagentRows.get(event.sessionId)?.row.state === 'running' ||
                launchedBy?.status === 'running'))));
      if (running !== runningSubagents.has(event.sessionId)) {
        const next = new Set(runningSubagents);
        if (running) next.add(event.sessionId);
        else next.delete(event.sessionId);
        runningSubagents = next;
      }
      if (withoutRow && !launchedBy && event.state === 'idle') {
        agents = agents.filter((agent) => agent.agentId !== event.sessionId);
      }
      const replayUnstated = trackReplayState(s, event);
      if (
        transcript === s.transcript &&
        subagentRows === s.subagentRows &&
        agents === s.agents &&
        runningSubagents === s.runningSubagents &&
        replayUnstated === s.replayUnstated
      ) {
        return s;
      }
      assertTranscriptInvariants(transcript);
      const next = { ...s, transcript, subagentRows, agents, runningSubagents, replayUnstated };
      // A launch tool call that names this child as its agent settles with it.
      const launchCallId = agents.find((agent) => agent.agentId === event.sessionId)?.toolCallId;
      if (event.state !== 'idle' || !launchCallId || !s.toolOwners.has(launchCallId)) return next;
      return reduce(
        next,
        {
          kind: 'event',
          at: input.at,
          event: {
            kind: 'tool_update',
            toolCallId: launchCallId,
            parentToolCallId: null,
            status: subagentOutcome(event.stopReason) === 'completed' ? 'completed' : 'failed',
          },
        },
        deps
      );
    }
    case 'subagent_update': {
      if (historyTrimmed) {
        const released = releaseDetachedAgent(s, event);
        if (released !== s) return released;
      }
      if (
        historyTrimmed &&
        !(event.toolCallId && s.toolOwners.has(event.toolCallId)) &&
        !s.agents.some(
          (agent) => agent.agentId === event.agentId || agent.toolCallId === event.toolCallId
        )
      ) {
        return s;
      }
      const agents = updateAgentSlice(s.agents, event, s.transcript.active?.id ?? null, input.at);
      const toolCallId =
        event.toolCallId ?? agents.find((agent) => agent.agentId === event.agentId)?.toolCallId;
      if (!toolCallId || !s.toolOwners.has(toolCallId)) return { ...s, agents };
      return reduce(
        { ...s, agents },
        {
          kind: 'event',
          at: input.at,
          event: { kind: 'tool_update', toolCallId, parentToolCallId: null, status: event.status },
        },
        deps
      );
    }
    default:
      break; // falls through to transcript handling below
  }

  if (isToolEvent(event)) {
    const knownCall = s.toolOwners.has(event.toolCallId);
    if (historyTrimmed && !knownCall && event.kind === 'subagent' && isToolUpdate(event)) {
      const released = releaseDetachedAgent(s, event);
      if (released !== s) return released;
    }
    if (
      s.prunedTools.has(event.toolCallId) ||
      (!knownCall && event.parentToolCallId !== null && s.prunedTools.has(event.parentToolCallId))
    ) {
      return s;
    }
    // After a trim, an unknown update cannot establish its own turn. An out-of-order
    // update can still apply when its start arrives, within the existing pending limit.
    if (isToolUpdate(event) && !knownCall && historyTrimmed) {
      return { ...s, pendingTools: [...s.pendingTools, event].slice(-128) };
    }
  }

  let t = s.transcript;
  let segment = s.segment;
  const plan = updatePlanSlice(s.plan, event, input.at);

  // OPEN boundary: a new user message starts a new turn.
  if (event.kind === 'message' && event.role === 'user') {
    if (isNewUserMessage(t.active, event, segment)) {
      t = closeActive(t, input.at);
      t = openTurn(t, deps, 'user');
      segment = initialSegment();
    }
  }

  const route = routeEvent(event, s.toolOwners, t.active?.id ?? null, s.planTurnId);
  // Only foreground content or a new root invocation can open an agent turn.
  if (route.turnId === null && route.foreground) {
    t = openTurn(t, deps, 'agent');
    segment = initialSegment();
  }
  const turnId = route.turnId ?? (route.foreground ? t.active?.id : null);
  const routedEvent = route.tool ?? event;
  if (!turnId) {
    // Keep a bounded window of unmatched notifications from incomplete replay.
    // They may establish ownership when their start/parent arrives; they never
    // create a turn merely because the provider emitted a status notification.
    return {
      ...s,
      agents: updateAgentSlice(s.agents, routedEvent, null, input.at),
      plan,
      pendingTools: route.tool ? [...s.pendingTools, route.tool].slice(-128) : s.pendingTools,
    };
  }

  const isActive = t.active?.id === turnId;
  const owner = isActive ? t.active : t.committed.find((turn) => turn.id === turnId);
  if (!owner) throw new Error(`ACP event owner turn not found: ${turnId}`);
  const materialized = materializeEvent(owner, segment, routedEvent, route.foreground, input.at);
  if (isActive) segment = materialized.segment;

  let toolOwners = s.toolOwners;
  if (route.tool) {
    const previous = toolOwners.get(route.tool.toolCallId);
    if (previous?.turnId !== turnId || previous.parentToolCallId !== route.tool.parentToolCallId) {
      toolOwners = new Map(toolOwners).set(route.tool.toolCallId, {
        turnId,
        parentToolCallId: route.tool.parentToolCallId,
      });
    }
  }
  const pendingForCall = route.tool
    ? s.pendingTools.filter((pending) => pending.toolCallId === route.tool?.toolCallId)
    : [];
  let items = materialized.turn.items;
  // An update observed before its start contains newer tool state than that
  // start's initial fields. For update-only recovery, the arriving patch wins.
  const operations = isToolUpdate(routedEvent)
    ? [...pendingForCall, materialized.event]
    : [materialized.event, ...pendingForCall];
  let agents = s.agents;
  for (const operation of operations) {
    items = foldItem(items, operation, turnId, input.at);
    agents = updateAgentSlice(agents, operation, turnId, input.at);
  }
  const updated = items === owner.items ? owner : { ...owner, items };
  const transcript = isActive
    ? { ...t, active: updated }
    : updated === owner
      ? t
      : { ...t, committed: t.committed.map((turn) => (turn.id === turnId ? updated : turn)) };
  let result: ParserState = {
    ...s,
    transcript,
    segment,
    agents,
    plan,
    toolOwners,
    planTurnId: event.kind === 'plan' ? turnId : s.planTurnId,
    pendingTools: pendingForCall.length
      ? s.pendingTools.filter((pending) => !pendingForCall.includes(pending))
      : s.pendingTools,
  };
  // A parent can establish ownership of previously unseen child calls. Remove
  // them before folding so each retained notification is replayed exactly once.
  const ready = result.pendingTools.filter(
    (pending) =>
      toolOwners.has(pending.toolCallId) ||
      ((!historyTrimmed || !isToolUpdate(pending)) &&
        pending.parentToolCallId !== null &&
        toolOwners.has(pending.parentToolCallId))
  );
  if (ready.length) {
    result = {
      ...result,
      pendingTools: result.pendingTools.filter((pending) => !ready.includes(pending)),
    };
    for (const pending of ready)
      result = reduce(result, { kind: 'event', event: pending, at: input.at }, deps);
  }
  assertTranscriptInvariants(result.transcript);
  return result;
}
