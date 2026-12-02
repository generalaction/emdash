import type { TranscriptSubagent } from '../models/turns';
import { isToolEvent } from './event-routing';
import type { NormalizedEvent } from './normalized-event';
import { AcpTranscriptParser } from './parser';
import type { TranscriptLimits } from './transcript-retention';

const CHILD_LIMIT = 256;
const HISTORY_LIMITS: TranscriptLimits = {
  turns: 64,
  items: 512,
  tools: 512,
  characters: 1024 * 1024,
};

interface SubagentTranscriptOptions {
  root?: AcpTranscriptParser;
  /** Route parentage outlives any transcript and includes launches without a session row. */
  routeFor?: (sessionId: string) => SubagentTranscriptRoute | undefined;
  childLimit?: number;
  historyLimits?: TranscriptLimits;
}

export interface SubagentTranscriptRoute {
  readonly parentSessionId: string;
  readonly active: boolean;
  readonly runEnded: boolean;
}

interface SubagentTranscript {
  readonly parser: AcpTranscriptParser;
  settled: boolean;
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
    private readonly onChanged: (sessionId: string) => void,
    private readonly options: SubagentTranscriptOptions = {}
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
    const ownerId = this.options.routeFor?.(sessionId)?.parentSessionId;
    const row = ownerId === undefined ? null : this.get(ownerId)?.subagentRow(sessionId);
    const fallback = this.parentByChild.get(sessionId);
    return (
      row ?? (fallback === undefined ? null : this.get(fallback)?.subagentRow(sessionId)) ?? null
    );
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
    const existing = this.children.get(sessionId);
    if (
      event.kind === 'subagent_session' &&
      (event.state == null || event.state === 'unknown') &&
      this.options.routeFor?.(event.sessionId)?.runEnded &&
      !existing?.parser.subagentRow(event.sessionId) &&
      !existing?.parser.agents.some((agent) => agent.agentId === event.sessionId)
    ) {
      // Without the original row, metadata would synthesize a running child.
      return;
    }
    const child = existing ?? this.createChild(sessionId, at);
    // A child's call can name the parent's launching call as its parent; that call is
    // not part of the child's transcript.
    const own =
      isToolEvent(event) &&
      event.parentToolCallId !== null &&
      !child.parser.knowsTool(event.parentToolCallId)
        ? { ...event, parentToolCallId: null }
        : event;
    child.parser.pushEvent(own, at);
    if (child.parser.activeTurn) child.settled = false;
    if (event.kind === 'subagent_session') {
      // Record parentage only when this announcement actually created the
      // child's row here; a suppressed (Agent-launched) row must not claim
      // parentage a later real row under another parent would need.
      if (
        event.sessionId !== sessionId &&
        this.options.routeFor?.(event.sessionId)?.parentSessionId !== sessionId &&
        !this.parentByChild.has(event.sessionId) &&
        child.parser.subagentRow(event.sessionId) !== null
      ) {
        this.parentByChild.set(event.sessionId, sessionId);
      }
    }
    this.retainHistory(child.parser);
    this.onChanged(sessionId);
    if (event.kind === 'subagent_session') {
      this.onChanged(event.sessionId);
      this.settleRun(event, at);
    }
    // A late update can fold to a fresh, inactive parser. Prefer actual retained history.
    this.evictSettledChildren(!existing && !child.parser.activeTurn ? sessionId : undefined);
  }

  /**
   * Applies a parent's report on a child: a child that went idle ended its run, so its
   * open turn is committed.
   */
  settle(event: Extract<NormalizedEvent, { kind: 'subagent_session' }>, at = Date.now()): void {
    this.settleRun(event, at);
    this.evictSettledChildren();
  }

  private settleRun(
    event: Extract<NormalizedEvent, { kind: 'subagent_session' }>,
    at: number
  ): void {
    const child = this.children.get(event.sessionId);
    if (child) {
      if (event.state === 'running' || event.state === 'requires_action') child.settled = false;
      if (event.state === 'idle' && !child.settled) {
        const hadActiveTurn = child.parser.activeTurn !== null;
        child.parser.endTurn(at);
        this.retainHistory(child.parser);
        child.settled = true;
        // Map order reflects when a child last settled. Late updates leave it in place.
        this.children.delete(event.sessionId);
        this.children.set(event.sessionId, child);
        if (hadActiveTurn) this.onChanged(event.sessionId);
      }
    }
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
    for (const { parser } of this.children.values()) {
      parser.endReplay(at);
      this.retainHistory(parser);
    }
    this.replaying = false;
    this.evictSettledChildren();
  }

  private createChild(sessionId: string, at: number): SubagentTranscript {
    const child = {
      parser: new AcpTranscriptParser({
        conversationId: `${this.conversationId}:subagent:${sessionId}`,
        sessionId,
      }),
      settled: false,
    };
    if (this.replaying) child.parser.beginReplay(at);
    this.children.set(sessionId, child);
    return child;
  }

  private parentOf(sessionId: string): string | undefined {
    return this.options.routeFor?.(sessionId)?.parentSessionId ?? this.parentByChild.get(sessionId);
  }

  private retainHistory(parser: AcpTranscriptParser): void {
    let activePaths: Set<string> | undefined;
    for (const sessionId of parser.retainHistory(
      this.options.historyLimits ?? HISTORY_LIMITS,
      (sessionId) => (activePaths ??= this.protectedChildren(false)).has(sessionId)
    )) {
      // For routed children this index is only used if another parser created a row.
      const fallback = this.parentByChild.get(sessionId);
      if (fallback !== undefined && !this.get(fallback)?.subagentRow(sessionId)) {
        this.parentByChild.delete(sessionId);
      }
      this.onChanged(sessionId);
    }
  }

  private evictSettledChildren(preferred?: string): void {
    const limit = this.options.childLimit ?? CHILD_LIMIT;
    while (this.children.size > limit) {
      const protectedIds = this.protectedChildren();
      const candidate =
        preferred !== undefined && this.children.has(preferred) && !protectedIds.has(preferred)
          ? preferred
          : [...this.children.keys()].find((id) => !protectedIds.has(id));
      if (candidate === undefined) return;
      this.children.delete(candidate);
      for (const [childId, parentId] of this.parentByChild) {
        if (parentId === candidate) this.parentByChild.delete(childId);
      }
      this.onChanged(candidate);
    }
  }

  private protectedChildren(includeHeldAncestors = true): Set<string> {
    const protectedIds = new Set<string>();
    const protect = (id: string | undefined) => {
      while (id !== undefined && !protectedIds.has(id)) {
        protectedIds.add(id);
        id = this.parentOf(id);
      }
    };
    for (const agent of this.options.root?.agents ?? []) {
      if (
        agent.status === 'running' &&
        (agent.background || this.options.routeFor?.(agent.agentId)?.active)
      ) {
        protect(agent.agentId);
      }
    }
    for (const [id, { parser }] of this.children) {
      // Keep held ancestors and rows, even when intermediate sessions have no transcript.
      if (parser.activeTurn) protect(id);
      else if (includeHeldAncestors) protect(this.parentOf(id));
      for (const agent of parser.agents) {
        if (agent.status !== 'running') continue;
        const route = this.options.routeFor?.(agent.agentId);
        if (parser.subagentRow(agent.agentId) || (route?.active && route.parentSessionId === id)) {
          protect(agent.agentId);
          protect(id);
        }
      }
    }
    return protectedIds;
  }
}
