import type { TranscriptSubagent } from '../models/turns';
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
    let count = 0;
    for (const { parser } of this.children.values()) {
      for (const agent of parser.agents) {
        if (agent.status === 'running' && parser.subagentRow(agent.agentId) !== null) {
          count += 1;
        }
      }
    }
    return count;
  }

  /** Folds one update the child sent on its own session. */
  push(sessionId: string, event: NormalizedEvent, at = Date.now()): void {
    if (event.kind === 'ignored' || event.kind === 'mcp_startup_failure') return;
    const child = this.child(sessionId, at);
    // A child's call can name the parent's launching call as its parent; that call is
    // not part of the child's transcript.
    const own =
      isToolEvent(event) &&
      event.parentToolCallId !== null &&
      !child.tools.has(event.parentToolCallId)
        ? { ...event, parentToolCallId: null }
        : event;
    child.parser.pushEvent(own, at);
    if (isToolEvent(own)) {
      child.tools.add(own.toolCallId);
      if (child.tools.size > SUBAGENT_TOOL_LIMIT) {
        const oldest = child.tools.values().next().value;
        if (oldest !== undefined) child.tools.delete(oldest);
      }
    }
    if (event.kind === 'subagent_session' && child.parser.subagentRow(event.sessionId) !== null) {
      this.recordRowOwner(event.sessionId, sessionId);
    }
    this.evictSettledChildren(sessionId);
    this.onChanged(sessionId);
    if (event.kind === 'subagent_session') {
      // A nested child's row changed.
      this.onChanged(event.sessionId);
      this.settle(event, at);
    }
  }

  /**
   * Applies a parent's report on a child: a child that went idle ended its run, so its
   * open turn is committed.
   */
  settle(event: Extract<NormalizedEvent, { kind: 'subagent_session' }>, at = Date.now()): void {
    if (event.state !== 'idle') return;
    const child = this.children.get(event.sessionId);
    if (!child) return;
    const hadActiveTurn = child.parser.activeTurn !== null;
    if (hadActiveTurn) child.parser.endTurn(at);
    // Move to the back so eviction drops the oldest settled children first.
    this.children.delete(event.sessionId);
    this.children.set(event.sessionId, child);
    this.evictSettledChildren();
    if (hadActiveTurn) this.onChanged(event.sessionId);
  }

  clear(): void {
    this.children.clear();
    this.rowOwners.clear();
  }

  /** The conversation replays: every child reports again and is folded as replayed. */
  beginReplay(): void {
    this.children.clear();
    this.rowOwners.clear();
    this.replaying = true;
  }

  endReplay(at = Date.now()): void {
    this.replaying = false;
    for (const { parser } of this.children.values()) parser.endReplay(at);
    this.evictSettledChildren();
  }

  private child(sessionId: string, at: number): SubagentTranscript {
    let child = this.children.get(sessionId);
    if (!child) {
      child = {
        parser: new AcpTranscriptParser({
          conversationId: `${this.conversationId}:subagent:${sessionId}`,
          sessionId,
          maxCommittedTurns: SUBAGENT_TURN_LIMIT,
        }),
        tools: new Set(),
      };
      if (this.replaying) child.parser.beginReplay(at);
      this.children.set(sessionId, child);
    }
    return child;
  }

  private isRunning(child: SubagentTranscript): boolean {
    return (
      child.parser.activeTurn !== null ||
      child.parser.agents.some((agent) => agent.status === 'running')
    );
  }

  private evictSettledChildren(keepSessionId?: string): void {
    if (this.children.size <= SUBAGENT_CHILD_LIMIT) return;
    for (const [sessionId, child] of this.children) {
      if (this.children.size <= SUBAGENT_CHILD_LIMIT) break;
      if (sessionId === keepSessionId || this.isRunning(child)) continue;
      this.children.delete(sessionId);
      for (const [rowId, ownerId] of this.rowOwners) {
        if (ownerId === sessionId) this.rowOwners.delete(rowId);
      }
    }
  }

  private recordRowOwner(nestedSessionId: string, ownerSessionId: string): void {
    this.rowOwners.set(nestedSessionId, ownerSessionId);
    if (this.rowOwners.size <= SUBAGENT_CHILD_LIMIT) return;
    for (const [rowId, ownerId] of this.rowOwners) {
      if (!this.children.get(ownerId)?.parser.subagentRow(rowId)) {
        this.rowOwners.delete(rowId);
      }
    }
  }
}
