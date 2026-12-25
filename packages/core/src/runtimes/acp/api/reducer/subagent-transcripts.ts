import type { SessionConfigState } from '../models/config';
import type { TranscriptSubagent } from '../models/turns';
import { isToolEvent } from './event-routing';
import type { NormalizedEvent } from '#primitives/acp-transcript/api';
import { AcpTranscriptParser } from './parser';

interface SubagentTranscriptOptions {
  root?: AcpTranscriptParser;
  routeFor?: (sessionId: string) => SubagentTranscriptRoute | undefined;
  childLimit?: number;
}

export interface SubagentTranscriptRoute {
  readonly parentSessionId: string;
  readonly active: boolean;
  readonly runEnded: boolean;
}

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
  /** Announcements can arrive before any child history, especially during replay. */
  private readonly firstSeen = new Set<string>();
  private readonly droppedConfigs = new Map<string, SessionConfigState>();
  private readonly droppedRows = new Map<
    string,
    { parentId: string; info: TranscriptSubagent; fromTool: boolean }
  >();
  /** Nested child session id → the child session that announced it. */
  private readonly parentByChild = new Map<string, string>();
  /** Children whose last announcement in a replay had no state. */
  private readonly replayUnstated = new Set<string>();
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

  /**
   * Whether subagent `sessionId` was announced or has sent on its own session, even when the
   * conversation shows it as its launch tool call instead of a subagent row.
   */
  hasSession(sessionId: string): boolean {
    return this.firstSeen.has(sessionId);
  }

  droppedConfig(sessionId: string): SessionConfigState | undefined {
    return this.droppedConfigs.get(sessionId);
  }

  observedSessionIds(): string[] {
    return [...this.children.keys(), ...this.droppedConfigs.keys()];
  }

  /** The row of subagent `sessionId` in `parent` or in one of these transcripts (nested). */
  row(parent: AcpTranscriptParser, sessionId: string): TranscriptSubagent | null {
    const direct = parent.subagentRow(sessionId);
    if (direct) return direct;
    const ownerId = this.parentByChild.get(sessionId);
    const row = ownerId === undefined ? null : this.get(ownerId)?.subagentRow(sessionId);
    return row ?? this.droppedRows.get(sessionId)?.info ?? null;
  }

  /**
   * How many subagents the children started (nested child sessions) are still running.
   * Other agents a child reports only as tool calls are its own work, not this conversation's.
   */
  runningNestedCount(): number {
    let count = 0;
    for (const [ownerId, { parser }] of this.children) {
      for (const agent of parser.agents) {
        if (agent.status !== 'running' || !parser.subagentRow(agent.agentId)) continue;
        const old = this.droppedRows.get(agent.agentId);
        // A recreated transcript can show a session row where the previous transcript
        // already represented that child with an Agent tool.
        if (old?.parentId === ownerId && old.fromTool) continue;
        count++;
      }
    }
    return count;
  }

  /** Folds one update the child sent on its own session. */
  push(sessionId: string, event: NormalizedEvent, at = Date.now()): void {
    if (event.kind === 'ignored' || event.kind === 'mcp_startup_failure') return;
    if (event.kind === 'subagent_session') {
      const childId = event.sessionId;
      const old = this.droppedRows.get(childId);
      if (
        old?.parentId === sessionId &&
        !this.get(sessionId)?.agents.some((agent) => agent.agentId === childId)
      ) {
        const route = this.options.routeFor?.(childId);
        const title = event.title === undefined ? old.info.title : event.title;
        const description =
          event.description === undefined ? old.info.description : event.description;
        if (
          route?.parentSessionId === sessionId &&
          (route.runEnded || this.replayUnstated.has(childId)) &&
          (event.state == null || event.state === 'unknown')
        ) {
          // A late metadata patch must not synthesize a new running row for a settled child.
          old.info = {
            ...old.info,
            title: title ?? undefined,
            description: description ?? undefined,
          };
          this.onChanged(childId);
          return;
        }
        event = { ...event, title, description };
      }
    }
    const existed = this.children.has(sessionId);
    const dropped = this.droppedConfigs.get(sessionId);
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
    if (dropped && !child.parser.activeTurn && child.parser.history.length === 0) {
      // Only a turn revives an evicted child, whatever its route says (replay can leave it
      // active); like `drop()`, any other update keeps only a new model or effort.
      this.children.delete(sessionId);
      const options = child.parser.config.options?.filter(
        (option) => option.category === 'model' || option.category === 'thought_level'
      );
      this.droppedConfigs.set(sessionId, own.kind === 'config' ? { ...dropped, options } : dropped);
      if (own.kind === 'config') this.onChanged(sessionId);
      return;
    }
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
    } else if (!existed) {
      this.evict();
    }
  }

  /**
   * Applies a parent's report on a child: a child that went idle ended its run, so its
   * open turn is committed.
   */
  settle(event: Extract<NormalizedEvent, { kind: 'subagent_session' }>, at = Date.now()): void {
    this.firstSeen.add(event.sessionId);
    if (event.state != null) this.replayUnstated.delete(event.sessionId);
    else if (this.replaying) this.replayUnstated.add(event.sessionId);
    const child = this.children.get(event.sessionId);
    if (event.state === 'idle' && child?.parser.activeTurn) {
      child.parser.endTurn(at);
      this.onChanged(event.sessionId);
    }
    this.evict();
  }

  clear(): void {
    this.children.clear();
    this.parentByChild.clear();
    this.firstSeen.clear();
    this.droppedConfigs.clear();
    this.droppedRows.clear();
    this.replayUnstated.clear();
  }

  /** The conversation replays: every child reports again and is folded as replayed. */
  beginReplay(): void {
    this.clear();
    this.replaying = true;
  }

  endReplay(at = Date.now()): void {
    this.replaying = false;
    for (const { parser } of this.children.values()) parser.endReplay(at);
    this.evict();
  }

  private child(sessionId: string, at: number): SubagentTranscript {
    let child = this.children.get(sessionId);
    if (!child) {
      this.firstSeen.add(sessionId);
      child = {
        parser: new AcpTranscriptParser({
          conversationId: `${this.conversationId}:subagent:${sessionId}`,
          sessionId,
        }),
        tools: new Set(),
      };
      if (this.replaying) child.parser.beginReplay(at);
      const config = this.droppedConfigs.get(sessionId);
      if (config?.options) child.parser.pushEvent({ kind: 'config', options: config.options }, at);
      this.droppedConfigs.delete(sessionId);
      this.children.set(sessionId, child);
    }
    return child;
  }

  private evict(): void {
    const limit = this.options.childLimit ?? 256;
    // A parent's replay can announce and settle every child before its history arrives.
    if (this.replaying) return;
    while (this.children.size > limit) {
      const protectedIds = new Set<string>();
      const parentOf = (id: string) =>
        this.options.routeFor?.(id)?.parentSessionId ?? this.parentByChild.get(id);
      const protect = (id: string | undefined) => {
        while (id !== undefined && !protectedIds.has(id)) {
          protectedIds.add(id);
          id = parentOf(id);
        }
      };
      const root = this.options.root;
      for (const id of this.firstSeen) {
        const route = this.options.routeFor?.(id);
        if (!route?.active) continue;
        const row = root && this.row(root, id);
        // The reducer closes replay announcements that never reported a state.
        if (row?.replayed && row.state === 'idle') continue;
        // Replay settles an unstated Agent-launched child with its launch call instead.
        const announcer = this.get(route.parentSessionId) ?? root;
        const launch = announcer?.agents.find((agent) => agent.agentId === id);
        // A dropped announcer left the launch's state in the child's row.
        const settled = row ? row.state === 'idle' : launch && launch.status !== 'running';
        if (this.replayUnstated.has(id) && settled) continue;
        protect(id);
      }
      for (const agent of root?.agents ?? []) {
        if (
          agent.background &&
          agent.status === 'running' &&
          !this.options.routeFor?.(agent.agentId)
        ) {
          protect(agent.agentId);
        }
      }
      for (const [id, { parser }] of this.children) {
        // Keep the rows that open retained descendants, even through a missing parent.
        const parent = parentOf(id);
        protect(parser.activeTurn ? id : parent);
        const rowOwner = this.parentByChild.get(id);
        if (rowOwner !== parent) protect(rowOwner);
        for (const agent of parser.agents) {
          if (
            agent.status === 'running' &&
            parser.subagentRow(agent.agentId) &&
            !this.options.routeFor?.(agent.agentId)
          ) {
            protect(id);
          }
        }
      }
      const oldest = [...this.firstSeen].find(
        (id) => this.children.has(id) && !protectedIds.has(id)
      );
      if (oldest === undefined) return;
      this.drop(oldest);
    }
  }

  private drop(sessionId: string): void {
    const { parser } = this.children.get(sessionId)!;
    const { options } = parser.config;
    this.droppedConfigs.set(sessionId, {
      options: options?.filter(
        (option) => option.category === 'model' || option.category === 'thought_level'
      ),
      availableCommands: [],
    });
    for (const agent of parser.agents) {
      const id = agent.agentId;
      const route = this.options.routeFor?.(id);
      const prior = this.droppedRows.get(id);
      if (this.parentByChild.get(id) !== sessionId && route?.parentSessionId !== sessionId)
        continue;
      if (route && prior?.parentId === route.parentSessionId && prior.parentId !== sessionId)
        continue;
      const row = parser.subagentRow(id);
      this.droppedRows.set(id, {
        parentId: sessionId,
        info: row ??
          (prior?.parentId === sessionId ? prior.info : undefined) ?? {
            kind: 'subagent-session',
            id: agent.toolCallId,
            seq: 0,
            sessionId: id,
            title: agent.name,
            state: agent.status === 'running' ? 'running' : 'idle',
            startedAt: agent.startedAt,
            endedAt: agent.completedAt,
          },
        fromTool: prior?.parentId === sessionId ? prior.fromTool : row === null,
      });
      this.onChanged(id);
    }
    this.children.delete(sessionId);
    this.onChanged(sessionId);
  }
}
