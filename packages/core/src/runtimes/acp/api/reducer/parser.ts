/**
 * AcpTranscriptParser — stateful wrapper around the pure composite reducer.
 *
 * A single push() call folds one raw ACP SessionUpdate into all slices:
 *   - transcript (committed turns + active turn)
 *   - config     (model / effort / permission / collaboration options + commands)
 *   - usage      (contextUsed / contextSize / cost)
 *   - title      (session info title)
 *
 * Two usage modes:
 *
 *   Live streaming (push / endTurn):
 *     const parser = new AcpTranscriptParser({ conversationId, enrich });
 *     parser.push(sessionUpdate);
 *     parser.endTurn();             // called when prompt() resolves
 *     parser.history;               // committed turns
 *     parser.activeTurn;            // in-flight turn, or null
 *     parser.config;                // latest config state
 *     parser.usage;                 // latest usage, or null
 *     parser.title;                 // latest title, or null
 *
 *   Bounded replay (static):
 *     const result = AcpTranscriptParser.replay(updates, { conversationId, enrich });
 *     result.committed;             // finalized turns
 *     result.active;                // null after bounded replay
 *     result.config;                // SessionConfigState
 *     result.usage;                 // SessionUsage | null
 *     result.title;                 // string | null
 *
 * Provider enrichment:
 *   Pass an optional EnrichHook; baseline decoding is owned by the reducer.
 */

import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { AgentState } from '../models/agents';
import type { SessionConfigState, SessionUsage } from '../models/config';
import type { PlanState } from '../models/plan';
import type { TranscriptSnapshot, TranscriptPosition } from '../models/transcript';
import type { TranscriptSubagent, TranscriptTurn, TranscriptTurnOutcome } from '../models/turns';
import { routeEvent } from './event-routing';
import type { EnrichHook, NormalizedEvent } from './normalized-event';
import { initialState, reduce, type ParserState, type ReducerDeps } from './reducer';

export interface AcpTranscriptParserDeps {
  conversationId: string;
  enrich?: EnrichHook;
  /** The ACP session this transcript belongs to; see `ReducerDeps.sessionId`. */
  sessionId?: string;
  /** Maximum committed turns kept in history; oldest committed turns are dropped beyond this. */
  maxCommittedTurns?: number;
}

export type ReplayResult = {
  committed: TranscriptTurn[];
  active: TranscriptTurn | null;
  config: SessionConfigState;
  usage: SessionUsage | null;
  title: string | null;
  agents: AgentState[];
  plan: PlanState | null;
};

export type ReplayEntry = SessionUpdate | { update: SessionUpdate; ts?: number; at?: number };

export class AcpTranscriptParser {
  private generation = crypto.randomUUID();
  private state: ParserState;
  private readonly deps: ReducerDeps;
  private backgroundAgents?: { agents: readonly AgentState[]; count: number };

  constructor(deps: AcpTranscriptParserDeps) {
    this.state = initialState();
    this.deps = { ...deps };
  }

  /**
   * Feed one raw ACP SessionUpdate into the parser.
   * Routes to the appropriate slice (transcript or config/usage/title).
   * For transcript-affecting variants, may open or close a turn.
   */
  push(update: SessionUpdate, at = Date.now()): void {
    this.state = reduce(this.state, { kind: 'update', update, at }, this.deps);
  }

  pushEvent(event: NormalizedEvent, at = Date.now()): void {
    this.state = reduce(this.state, { kind: 'event', event, at }, this.deps);
  }

  /** Shared with SessionCell so async state updates cannot create foreground activity. */
  advancesForeground(event: NormalizedEvent): boolean {
    return routeEvent(
      event,
      this.state.toolOwners,
      this.activeTurn?.id ?? null,
      this.state.planTurnId
    ).foreground;
  }

  get position(): TranscriptPosition {
    return {
      generation: this.generation,
      historyRevision: this.historyRevision,
      lastCommittedTurnSeq: this.history.at(-1)?.seq ?? null,
    };
  }

  get snapshot(): TranscriptSnapshot {
    return { ...this.position, activeTurn: this.activeTurn };
  }

  /** Changes to committed history, including newly settled turns. */
  get historyRevision(): number {
    return this.state.historyRevision;
  }

  /**
   * Explicitly close the active transcript turn.
   * Call this when prompt() resolves (stopReason is discarded — it belongs to
   * the session state machine, not the transcript).
   * No-op when there is no active turn.
   */
  endTurn(at = Date.now()): void {
    this.state = reduce(this.state, { kind: 'turn_end', at }, this.deps);
  }

  settleTurn(outcome: TranscriptTurnOutcome, at = Date.now()): void {
    this.state = reduce(this.state, { kind: 'turn_end', outcome, at }, this.deps);
  }

  beginReplay(at = Date.now()): void {
    this.generation = crypto.randomUUID();
    this.state = reduce(this.state, { kind: 'replay_start', at }, this.deps);
    this.backgroundAgents = undefined;
  }

  endReplay(at = Date.now()): void {
    this.state = reduce(this.state, { kind: 'replay_end', at }, this.deps);
  }

  /**
   * Reset all slices to their initial state.
   */
  reset(): void {
    this.generation = crypto.randomUUID();
    this.state = initialState();
    this.backgroundAgents = undefined;
  }

  /** All finalized, committed turns in chronological order. */
  get history(): readonly TranscriptTurn[] {
    return this.state.transcript.committed;
  }

  /** The in-flight turn, or null when the session is idle. */
  get activeTurn(): TranscriptTurn | null {
    return this.state.transcript.active;
  }

  /** Latest materialized session config (models / efforts / modes / commands). */
  get config(): SessionConfigState {
    return this.state.config;
  }

  /** Latest context-window usage, or null until the first usage_update arrives. */
  get usage(): SessionUsage | null {
    return this.state.usage;
  }

  /** Latest session title from session_info_update, or null. */
  get title(): string | null {
    return this.state.title;
  }

  get agents(): readonly AgentState[] {
    return this.state.agents;
  }

  get runningBackgroundAgentCount(): number {
    const { agents } = this.state;
    if (this.backgroundAgents?.agents !== agents) {
      let count = 0;
      for (const agent of agents) {
        if (agent.background === true && agent.status === 'running') count += 1;
      }
      this.backgroundAgents = { agents, count };
    }
    return this.backgroundAgents.count;
  }

  /** The subagent row announced on this transcript for `sessionId`, or null. */
  subagentRow(sessionId: string): TranscriptSubagent | null {
    return this.state.subagentRows.get(sessionId)?.row ?? null;
  }

  get runningSubagentIds(): ReadonlySet<string> {
    return this.state.runningSubagents;
  }

  hasTool(toolCallId: string): boolean {
    return this.state.toolOwners.has(toolCallId);
  }

  wasToolPruned(toolCallId: string): boolean {
    return this.state.prunedTools.has(toolCallId);
  }

  subagentRowIds(): IterableIterator<string> {
    return this.state.subagentRows.keys();
  }

  get plan(): PlanState | null {
    return this.state.plan;
  }

  /**
   * Fold a finite iterable of SessionUpdates and return all four slices.
   *
   * The trailing active transcript turn (if any) is closed at EOF — there is
   * no stopReason available during replay. Config / usage / title are returned
   * as-of the last update seen.
   *
   * @param updates  An iterable of raw ACP SessionUpdate notifications.
   * @param deps     conversationId + optional EnrichHook.
   * @returns        { committed, active, config, usage, title }
   */
  static replay(updates: Iterable<ReplayEntry>, deps: AcpTranscriptParserDeps): ReplayResult {
    const parser = new AcpTranscriptParser(deps);
    let at = 0;

    parser.beginReplay(at);
    for (const entry of updates) {
      const update = 'sessionUpdate' in entry ? entry : entry.update;
      at = 'sessionUpdate' in entry ? at : (entry.at ?? entry.ts ?? at);
      parser.push(update, at);
      at += 1;
    }
    parser.endReplay(at);

    return {
      committed: [...parser.history],
      active: parser.activeTurn,
      config: parser.config,
      usage: parser.usage,
      title: parser.title,
      agents: [...parser.agents],
      plan: parser.plan,
    };
  }
}
