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
import { routeEvent, type ToolEvent, type ToolOwner } from './event-routing';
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

export interface ParserState {
  transcript: TranscriptSlice;
  config: SessionConfigState;
  usage: SessionUsage | null;
  title: string | null;
  segment: SegmentState;
  agents: AgentState[];
  plan: PlanState | null;
  toolOwners: ReadonlyMap<string, ToolOwner>;
  pendingTools: readonly ToolEvent[];
  planTurnId: string | null;
  historyRevision: number;
  /** Between `replay_start` and `replay_end`. */
  replaying: boolean;
  /** Children announced in this replay that have not reported a state since. */
  replayUnstated: ReadonlySet<string>;
  /** Owner turn seq per announced child session id, for row lookup by id. */
  subagentRowTurns: ReadonlyMap<string, number>;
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
    pendingTools: [],
    planTurnId: null,
    historyRevision: 0,
    replaying: false,
    replayUnstated: new Set(),
    subagentRowTurns: new Map(),
  };
}

function nextTurnIndex(t: TranscriptSlice): number {
  return t.committed.length + (t.active ? 1 : 0);
}

function nextTurnSeq(t: TranscriptSlice): number {
  return t.committed.at(-1)?.seq !== undefined ? t.committed.at(-1)!.seq + 1 : 0;
}

function openTurn(
  t: TranscriptSlice,
  deps: ReducerDeps,
  initiator: TranscriptTurnInitiator,
  startedAt: number | undefined
): TranscriptSlice {
  const id = makeTurnId(deps.conversationId, nextTurnIndex(t));
  const turn: TranscriptTurn = {
    id,
    seq: nextTurnSeq(t),
    initiator,
    items: [],
    ...(startedAt === undefined ? {} : { startedAt }),
  };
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
    items: finalizeItems(t.active.items, at, outcome),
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
  const status =
    event.status === null && existing
      ? event.kind === 'subagent' && event.agentId !== undefined && existing.status === 'failed'
        ? 'running'
        : existing.status
      : toAgentStatus(event.status);
  const completedAt = status === 'completed' || status === 'failed' ? { completedAt: at } : {};
  const previous = existing
    ? (({ completedAt: _previousCompletedAt, ...rest }) => rest)(existing)
    : undefined;

  if (event.kind === 'subagent') {
    const next: AgentState = {
      ...(previous ?? {}),
      agentId,
      toolCallId,
      launchTurnId: existing?.launchTurnId ?? launchTurnId,
      name: event.title,
      status,
      startedAt: existing ? existing.startedAt : at,
      ...(event.background !== undefined ? { background: event.background } : {}),
      ...(event.outputFile !== undefined ? { outputFile: event.outputFile } : {}),
      ...completedAt,
    };
    return idx >= 0 ? agents.map((agent, i) => (i === idx ? next : agent)) : [...agents, next];
  }

  const next: AgentState = {
    ...(previous ?? {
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

function replaceTurn(t: TranscriptSlice, turn: TranscriptTurn): TranscriptSlice {
  if (t.active?.id === turn.id) return { ...t, active: turn };
  return {
    ...t,
    committed: t.committed.map((candidate) => (candidate.id === turn.id ? turn : candidate)),
  };
}

/**
 * Announce or patch the subagent item for `event.sessionId`. The first announcement places
 * it in the active turn (or the latest turn, for a child announced between turns); later
 * updates patch it wherever it is.
 */
function upsertSubagent(
  t: TranscriptSlice,
  event: SubagentSessionEvent,
  at: number,
  deps: ReducerDeps,
  replaying: boolean
): { slice: TranscriptSlice; turnSeq: number } {
  const turns = t.active ? [...t.committed, t.active] : t.committed;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i];
    const idx = turn.items.findIndex(
      (item) => item.kind === 'subagent-session' && item.sessionId === event.sessionId
    );
    if (idx < 0) continue;
    const item = turn.items[idx] as TranscriptSubagent;
    const next = patchSubagent(item, event, at, replaying);
    if (next === item) return { slice: t, turnSeq: turn.seq };
    return {
      slice: replaceTurn(t, { ...turn, items: turn.items.map((it, j) => (j === idx ? next : it)) }),
      turnSeq: turn.seq,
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
  if (t.active) return { slice: { ...t, active: turn }, turnSeq: turn.seq };
  return {
    slice: { committed: [...t.committed.slice(0, -1), turn], active: null },
    turnSeq: turn.seq,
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

/**
 * Pure reducer: (ParserState, ReducerInput, ReducerDeps) → ParserState.
 * All state changes return a new ParserState; no mutation occurs.
 */
export function reduce(s: ParserState, input: ReducerInput, deps: ReducerDeps): ParserState {
  const next = reduceInput(s, input, deps);
  if (input.kind === 'replay_start') return next;
  return next.transcript.committed === s.transcript.committed
    ? next
    : { ...next, historyRevision: s.historyRevision + 1 };
}

function reduceInput(s: ParserState, input: ReducerInput, deps: ReducerDeps): ParserState {
  if (input.kind === 'replay_start') {
    return { ...initialState(), replaying: true };
  }

  if (input.kind === 'replay_end') {
    const settled = settleUnstatedChildren(s, input.at, deps);
    const transcript = closeActive(settled.transcript, input.at);
    assertTranscriptInvariants(transcript);
    const done = { segment: initialSegment(), replaying: false, replayUnstated: new Set<string>() };
    return transcript === settled.transcript
      ? { ...settled, ...done }
      : { ...settled, transcript, ...done };
  }

  if (input.kind === 'turn_end') {
    const active = s.transcript.active;
    const cancelledLaunches =
      input.outcome?.kind === 'cancelled' && active
        ? collectLaunchingSubagentCallIds(active.items)
        : null;
    const timed =
      active?.startedAt === undefined
        ? s.transcript
        : {
            ...s.transcript,
            active: { ...active, durationMs: Math.max(0, input.at - active.startedAt) },
          };
    const transcript = closeActive(timed, input.at, input.outcome);
    const hasMatchingAgent =
      cancelledLaunches !== null &&
      cancelledLaunches.size > 0 &&
      s.agents.some(
        (agent) => agent.status === 'running' && cancelledLaunches.has(agent.toolCallId)
      );
    const agents = hasMatchingAgent
      ? s.agents.map((agent) =>
          agent.status === 'running' && cancelledLaunches.has(agent.toolCallId)
            ? { ...agent, status: 'failed' as const, completedAt: input.at }
            : agent
        )
      : s.agents;
    if (transcript === s.transcript && agents === s.agents) {
      return { ...s, segment: initialSegment() };
    }
    return { ...s, transcript, agents, segment: initialSegment() };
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
      if (!s.replaying) assertTranscriptInvariants(transcript);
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
      const upserted = launchedBy
        ? null
        : upsertSubagent(s.transcript, event, input.at, deps, s.replaying);
      const transcript = upserted?.slice ?? s.transcript;
      const agents = updateSubagentAgent(s.agents, event, input.at);
      const replayUnstated = trackReplayState(s, event);
      if (
        transcript === s.transcript &&
        agents === s.agents &&
        replayUnstated === s.replayUnstated
      ) {
        return s;
      }
      if (!s.replaying) assertTranscriptInvariants(transcript);
      const subagentRowTurns =
        upserted && s.subagentRowTurns.get(event.sessionId) !== upserted.turnSeq
          ? new Map(s.subagentRowTurns).set(event.sessionId, upserted.turnSeq)
          : s.subagentRowTurns;
      const next = { ...s, transcript, agents, replayUnstated, subagentRowTurns };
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

  let t = s.transcript;
  let segment = s.segment;
  const plan = updatePlanSlice(s.plan, event, input.at);
  const startedAt = s.replaying ? undefined : input.at;

  // OPEN boundary: a new user message starts a new turn.
  if (event.kind === 'message' && event.role === 'user') {
    if (isNewUserMessage(t.active, event, segment)) {
      t = closeActive(t, input.at);
      t = openTurn(t, deps, 'user', startedAt);
      segment = initialSegment();
    }
  }

  const route = routeEvent(event, s.toolOwners, t.active?.id ?? null, s.planTurnId);
  // Only foreground content or a new root invocation can open an agent turn.
  if (route.turnId === null && route.foreground) {
    t = openTurn(t, deps, 'agent', startedAt);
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
  const isUpdate =
    routedEvent.kind === 'tool_update' ||
    ('operation' in routedEvent && routedEvent.operation === 'update');
  const operations = isUpdate
    ? [...pendingForCall, materialized.event]
    : [materialized.event, ...pendingForCall];
  let agents = s.agents;
  for (const operation of operations) {
    items = foldItem(items, operation, turnId, input.at);
    const staysCancelledLaunch =
      operation.kind === 'subagent' &&
      operation.agentId === undefined &&
      operation.status !== 'completed' &&
      hasCancelledSpawnToolCall(items, operation.toolCallId);
    if (!staysCancelledLaunch) {
      agents = updateAgentSlice(agents, operation, turnId, input.at);
    }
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
  if (result.pendingTools.length > 0) {
    const ready = result.pendingTools.filter(
      (pending) =>
        toolOwners.has(pending.toolCallId) ||
        (pending.parentToolCallId !== null && toolOwners.has(pending.parentToolCallId))
    );
    if (ready.length) {
      result = {
        ...result,
        pendingTools: result.pendingTools.filter((pending) => !ready.includes(pending)),
      };
      for (const pending of ready)
        result = reduce(result, { kind: 'event', event: pending, at: input.at }, deps);
    }
  }
  if (!s.replaying) assertTranscriptInvariants(result.transcript);
  return result;
}

function collectLaunchingSubagentCallIds(
  items: readonly (TranscriptItem | ToolNode)[],
  out = new Set<string>()
): Set<string> {
  for (const item of items) {
    const isLaunchingSubagent =
      item.kind === 'spawn-subagent-tool-call' &&
      item.status === 'running' &&
      !(item.background === true && item.agentId);
    if (isLaunchingSubagent) {
      out.add(item.toolCallId);
    } else if ('background' in item && item.background === true) {
      continue;
    }
    if ('children' in item && item.children?.length) {
      collectLaunchingSubagentCallIds(item.children, out);
    }
  }
  return out;
}

function hasCancelledSpawnToolCall(
  items: readonly (TranscriptItem | ToolNode)[],
  toolCallId: string
): boolean {
  for (const item of items) {
    if (
      item.kind === 'spawn-subagent-tool-call' &&
      item.toolCallId === toolCallId &&
      item.outcome === 'cancelled'
    ) {
      return true;
    }
    if ('children' in item && item.children?.length) {
      if (hasCancelledSpawnToolCall(item.children, toolCallId)) return true;
    }
  }
  return false;
}
