import type { TranscriptSubagent } from '../models/turns';
import { isToolEvent } from './event-routing';
import type { NormalizedEvent } from './normalized-event';
import { AcpTranscriptParser } from './parser';

/** Subagent transcripts kept per conversation; the oldest settled child is dropped beyond this. */
export const SUBAGENT_CHILD_LIMIT = 256;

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
 *
 * At most `childLimit` transcripts are kept: beyond it the oldest settled child is
 * dropped, but never a running child and never an ancestor of a child still held.
 * A dropped child that resumes simply gets a fresh transcript — the router still
 * routes every child regardless of what is held here.
 */
export class SubagentTranscripts {
  private readonly children = new Map<string, SubagentTranscript>();
  /** Nested child session id → the child session that announced it. */
  private readonly parentByChild = new Map<string, string>();
  private readonly reportedRunning = new Map<string, 'running' | 'unstated'>();
  /** While the conversation replays, so is every child, nested ones too. */
  private replaying = false;

  constructor(
    private readonly conversationId: string,
    private readonly onChanged: (sessionId: string) => void,
    private readonly childLimit: number = SUBAGENT_CHILD_LIMIT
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
    const existing = this.children.has(sessionId);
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
    if (child.parser.activeTurn) child.settled = false;
    if (isToolEvent(own)) child.tools.add(own.toolCallId);
    this.onChanged(sessionId);
    if (event.kind === 'subagent_session') {
      // Record parentage for every nested announcement, row or not: row lookup
      // and ancestor protection both walk this map.
      this.parentByChild.set(event.sessionId, sessionId);
      // A nested child's row changed.
      this.onChanged(event.sessionId);
      this.settle(event, at);
    }
    if (!existing) this.evictSettledChildren();
  }

  /**
   * Applies a parent's report on a child: a child that went idle ended its run, so its
   * open turn is committed and it becomes evictable.
   */
  settle(event: Extract<NormalizedEvent, { kind: 'subagent_session' }>, at = Date.now()): void {
    const { sessionId, state } = event;
    const child = this.children.get(sessionId);
    if (state === 'running' || state === 'requires_action') {
      this.reportedRunning.set(sessionId, 'running');
      if (child) child.settled = false;
      return;
    }
    if (state !== 'idle') {
      if (state === undefined && !child?.settled && !this.reportedRunning.has(sessionId)) {
        this.reportedRunning.set(sessionId, 'unstated');
      }
      return;
    }
    this.reportedRunning.delete(sessionId);
    if (!child || child.settled) return;
    const hadActiveTurn = child.parser.activeTurn !== null;
    if (hadActiveTurn) child.parser.endTurn(at);
    child.settled = true;
    // Most-recently-settled last, so eviction drops the oldest settled first.
    this.children.delete(sessionId);
    this.children.set(sessionId, child);
    if (hadActiveTurn) this.onChanged(sessionId);
    this.evictSettledChildren();
  }

  clear(): void {
    this.children.clear();
    this.parentByChild.clear();
    this.reportedRunning.clear();
  }

  /** The conversation replays: every child reports again and is folded as replayed. */
  beginReplay(): void {
    this.clear();
    this.replaying = true;
  }

  endReplay(at = Date.now()): void {
    this.replaying = false;
    for (const { parser } of this.children.values()) parser.endReplay(at);
    // Children announced in the replay that never reported a state are settled:
    // nothing since has marked them running.
    for (const [sessionId, state] of this.reportedRunning) {
      if (state !== 'unstated') continue;
      this.reportedRunning.delete(sessionId);
      const child = this.children.get(sessionId);
      if (child) child.settled = true;
    }
    this.evictSettledChildren();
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
        settled: false,
      };
      if (this.replaying) child.parser.beginReplay(at);
      this.children.set(sessionId, child);
    }
    return child;
  }

  private evictSettledChildren(): void {
    while (this.children.size > this.childLimit) {
      const candidate = this.oldestEvictable();
      if (candidate === undefined) return;
      this.children.delete(candidate);
      this.parentByChild.delete(candidate);
      for (const [childId, parentId] of this.parentByChild) {
        if (parentId === candidate && !this.children.has(childId)) {
          this.parentByChild.delete(childId);
        }
      }
      this.reportedRunning.delete(candidate);
      this.onChanged(candidate);
    }
  }

  private oldestEvictable(): string | undefined {
    // Ancestors of any held child are kept: dropping one would orphan the
    // descendant's row lookup and its place in the conversation.
    const withHeldDescendant = new Set<string>();
    for (const sessionId of this.children.keys()) {
      let parentId = this.parentByChild.get(sessionId);
      while (parentId !== undefined && !withHeldDescendant.has(parentId)) {
        withHeldDescendant.add(parentId);
        parentId = this.parentByChild.get(parentId);
      }
    }
    for (const [sessionId, child] of this.children) {
      if (withHeldDescendant.has(sessionId)) continue;
      if (this.reportedRunning.get(sessionId) === 'running') continue;
      if (child.parser.activeTurn !== null) continue;
      if (child.parser.agents.some((agent) => agent.status === 'running')) continue;
      if (!child.settled) continue;
      return sessionId;
    }
    return undefined;
  }
}
