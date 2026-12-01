import type { TranscriptSubagent, TranscriptTurn } from '../models/turns';
import { isToolEvent } from './event-routing';
import type { NormalizedEvent } from './normalized-event';
import { AcpTranscriptParser } from './parser';

/** Subagent transcripts kept per conversation; the oldest settled child is dropped beyond this. */
export const SUBAGENT_CHILD_LIMIT = 256;
/** Committed turns kept per subagent transcript; the oldest turns are dropped beyond this. */
export const SUBAGENT_TURN_LIMIT = 64;
/** Tool call ids remembered per subagent to strip parent-session links; the oldest id is dropped beyond this. */
export const SUBAGENT_TOOL_LIMIT = 512;

interface SubagentTranscript {
  readonly parser: AcpTranscriptParser;
  /** Tool calls the child reported itself; any other parent belongs to another session. */
  readonly tools: Set<string>;
  settled: boolean;
}

/**
 * The transcripts of a conversation's subagents (ACP child sessions), one per child
 * session id, including nested children. Each is folded by the same reducer as the
 * conversation's own transcript.
 */
export class SubagentTranscripts {
  private readonly children = new Map<string, SubagentTranscript>();
  /** Nested subagent session id → the child session id whose transcript holds its row. */
  private readonly rowOwners = new Map<string, string>();
  private readonly reportedRunning = new Map<string, 'running' | 'unstated'>();
  private readonly evicted = new Set<string>();
  private nestedCount = 0;
  /** While the conversation replays, so is every child, nested ones too. */
  private replaying = false;

  constructor(
    private readonly conversationId: string,
    private readonly onChanged: (sessionId: string) => void
  ) {}

  get(sessionId: string): AcpTranscriptParser | undefined {
    return this.children.get(sessionId)?.parser;
  }

  sessionIds(): string[] {
    return [...this.children.keys()];
  }

  /** The row of subagent `sessionId` in `parent` or in one of these transcripts (nested). */
  row(parent: AcpTranscriptParser, sessionId: string): TranscriptSubagent | null {
    const direct = parent.subagentRow(sessionId);
    if (direct) return direct;
    const ownerId = this.rowOwners.get(sessionId);
    if (ownerId === undefined) return null;
    return this.children.get(ownerId)?.parser.subagentRow(sessionId) ?? null;
  }

  /**
   * How many subagents the children started (nested child sessions) are still running.
   * Other agents a child reports only as tool calls are its own work, not this conversation's.
   */
  runningNestedCount(): number {
    return this.nestedCount;
  }

  /** Folds one update the child sent on its own session. */
  push(sessionId: string, event: NormalizedEvent, at = Date.now()): void {
    if (event.kind === 'ignored' || event.kind === 'mcp_startup_failure') return;
    if (this.evicted.has(sessionId)) return;
    const existing = this.children.get(sessionId);
    const child = existing ?? this.createChild(sessionId, at);
    const previous = child.parser.history;
    const agents = child.parser.agents;
    const running = child.parser.runningSubagentIds.size;
    // A child's call can name the parent's launching call as its parent; that call is
    // not part of the child's transcript.
    const own =
      isToolEvent(event) &&
      event.parentToolCallId !== null &&
      !child.tools.has(event.parentToolCallId) &&
      !child.parser.wasToolPruned(event.parentToolCallId)
        ? { ...event, parentToolCallId: null }
        : event;
    child.parser.pushEvent(own, at);
    if (child.parser.activeTurn) child.settled = false;
    this.nestedCount += child.parser.runningSubagentIds.size - running;
    this.pruneDroppedRows(sessionId, child, previous);
    if (isToolEvent(own) && child.parser.hasTool(own.toolCallId)) {
      child.tools.add(own.toolCallId);
      if (child.tools.size > SUBAGENT_TOOL_LIMIT) {
        const oldest = child.tools.values().next().value;
        if (oldest !== undefined) child.tools.delete(oldest);
      }
    }
    if (event.kind === 'subagent_session') {
      if (child.parser.subagentRow(event.sessionId)) {
        this.rowOwners.set(event.sessionId, sessionId);
      }
      this.settle(event, at);
      this.onChanged(event.sessionId);
    }
    if (!existing || child.parser.agents !== agents) this.evictSettledChildren();
    if (this.children.has(sessionId)) this.onChanged(sessionId);
  }

  /** Applies a parent's activity report and commits the child's turn when it goes idle. */
  settle(event: Extract<NormalizedEvent, { kind: 'subagent_session' }>, at = Date.now()): void {
    const { sessionId, state } = event;
    const child = this.children.get(sessionId);
    if (state === 'running' || state === 'requires_action') {
      this.evicted.delete(sessionId);
      this.reportedRunning.set(sessionId, 'running');
      if (child) child.settled = false;
      return;
    }
    if (state !== 'idle') {
      if (state === undefined && !child?.settled && !this.evicted.has(sessionId)) {
        if (!this.reportedRunning.has(sessionId)) this.reportedRunning.set(sessionId, 'unstated');
      }
      return;
    }
    this.reportedRunning.delete(sessionId);
    if (!child || child.settled) return;
    const previous = child.parser.history;
    const hadActiveTurn = child.parser.activeTurn !== null;
    if (hadActiveTurn) child.parser.endTurn(at);
    this.pruneDroppedRows(sessionId, child, previous);
    child.settled = true;
    // Move to the back when the run settles, keeping duplicate idle reports in place.
    this.children.delete(sessionId);
    this.children.set(sessionId, child);
    this.evictSettledChildren();
    if (hadActiveTurn && this.children.has(sessionId)) this.onChanged(sessionId);
  }

  clear(): void {
    this.children.clear();
    this.rowOwners.clear();
    this.reportedRunning.clear();
    this.evicted.clear();
    this.nestedCount = 0;
    this.replaying = false;
  }

  /** The conversation replays: every child reports again and is folded as replayed. */
  beginReplay(): void {
    this.clear();
    this.replaying = true;
  }

  endReplay(at = Date.now()): void {
    this.replaying = false;
    for (const [sessionId, state] of this.reportedRunning) {
      if (state === 'unstated') this.reportedRunning.delete(sessionId);
    }
    for (const [sessionId, child] of this.children) {
      const previous = child.parser.history;
      const running = child.parser.runningSubagentIds.size;
      child.parser.endReplay(at);
      this.nestedCount += child.parser.runningSubagentIds.size - running;
      this.pruneDroppedRows(sessionId, child, previous);
    }
    this.evictSettledChildren();
  }

  private createChild(sessionId: string, at: number): SubagentTranscript {
    const child = {
      parser: new AcpTranscriptParser({
        conversationId: `${this.conversationId}:subagent:${sessionId}`,
        sessionId,
        maxCommittedTurns: SUBAGENT_TURN_LIMIT,
      }),
      tools: new Set<string>(),
      settled: false,
    };
    if (this.replaying) child.parser.beginReplay(at);
    this.children.set(sessionId, child);
    return child;
  }

  private evictSettledChildren(): void {
    if (this.children.size <= SUBAGENT_CHILD_LIMIT) return;
    const protectedIds = new Set<string>();
    for (const [sessionId, { parser }] of this.children) {
      if (
        !this.reportedRunning.has(sessionId) &&
        parser.activeTurn === null &&
        parser.runningSubagentIds.size === 0 &&
        !parser.agents.some((agent) => agent.status === 'running')
      ) {
        continue;
      }
      let childId: string | undefined = sessionId;
      while (childId !== undefined && !protectedIds.has(childId)) {
        protectedIds.add(childId);
        childId = this.rowOwners.get(childId);
      }
    }
    for (const [sessionId, { parser }] of this.children) {
      if (this.children.size <= SUBAGENT_CHILD_LIMIT) break;
      if (protectedIds.has(sessionId)) continue;
      this.children.delete(sessionId);
      this.rowOwners.delete(sessionId);
      for (const rowId of parser.subagentRowIds()) {
        if (this.rowOwners.get(rowId) === sessionId) this.rowOwners.delete(rowId);
      }
      this.evicted.add(sessionId);
      if (this.evicted.size > SUBAGENT_CHILD_LIMIT) {
        this.evicted.delete(this.evicted.values().next().value!);
      }
      this.onChanged(sessionId);
    }
  }

  private pruneDroppedRows(
    sessionId: string,
    child: SubagentTranscript,
    previous: readonly TranscriptTurn[]
  ): void {
    const first = child.parser.history[0];
    if (!first || !previous[0] || first.seq <= previous[0].seq) return;
    for (const turn of previous) {
      if (turn.seq >= first.seq) break;
      for (const item of turn.items) {
        if (
          item.kind === 'subagent-session' &&
          this.rowOwners.get(item.sessionId) === sessionId &&
          // A live child's owner link is also the ancestor chain eviction
          // walks to protect running descendants; keep it while that child
          // still has a transcript (its row lookup just resolves to null).
          !this.children.has(item.sessionId)
        ) {
          this.rowOwners.delete(item.sessionId);
        }
      }
    }
    for (const id of child.tools) {
      if (!child.parser.hasTool(id)) child.tools.delete(id);
    }
  }
}
