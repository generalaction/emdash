import type { TranscriptSubagent } from '../models/turns';
import { isToolEvent } from './event-routing';
import type { NormalizedEvent } from './normalized-event';
import { AcpTranscriptParser } from './parser';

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
  /** Nested child session id → the child session that announced it. */
  private readonly parentByChild = new Map<string, string>();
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
    const ownerId = this.parentByChild.get(sessionId);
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
      count += parser.agents.filter(
        (agent) => agent.status === 'running' && parser.subagentRow(agent.agentId) !== null
      ).length;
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
    if (isToolEvent(own)) child.tools.add(own.toolCallId);
    this.onChanged(sessionId);
    if (event.kind === 'subagent_session') {
      // Record parentage only when this announcement actually created the
      // child's row here; a suppressed (Agent-launched) row must not claim
      // parentage a later real row under another parent would need.
      if (
        event.sessionId !== sessionId &&
        !this.parentByChild.has(event.sessionId) &&
        child.parser.subagentRow(event.sessionId) !== null
      ) {
        this.parentByChild.set(event.sessionId, sessionId);
      }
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
    if (!child?.parser.activeTurn) return;
    child.parser.endTurn(at);
    this.onChanged(event.sessionId);
  }

  clear(): void {
    this.children.clear();
    this.parentByChild.clear();
  }

  /** The conversation replays: every child reports again and is folded as replayed. */
  beginReplay(): void {
    this.clear();
    this.replaying = true;
  }

  endReplay(at = Date.now()): void {
    this.replaying = false;
    for (const { parser } of this.children.values()) parser.endReplay(at);
  }

  private child(sessionId: string, at: number): SubagentTranscript {
    let child = this.children.get(sessionId);
    if (!child) {
      child = {
        parser: new AcpTranscriptParser({
          conversationId: `${this.conversationId}:subagent:${sessionId}`,
          sessionId,
        }),
        tools: new Set(),
      };
      if (this.replaying) child.parser.beginReplay(at);
      this.children.set(sessionId, child);
    }
    return child;
  }
}
