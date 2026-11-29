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

  /** Folds one update the child sent on its own session. */
  push(sessionId: string, event: NormalizedEvent, at = Date.now()): void {
    if (event.kind === 'ignored' || event.kind === 'mcp_startup_failure') return;
    const child = this.child(sessionId);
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
    if (event.kind === 'subagent_session') this.settle(event, at);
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
  }

  private child(sessionId: string): SubagentTranscript {
    let child = this.children.get(sessionId);
    if (!child) {
      child = {
        parser: new AcpTranscriptParser({
          conversationId: `${this.conversationId}:subagent:${sessionId}`,
          sessionId,
        }),
        tools: new Set(),
      };
      this.children.set(sessionId, child);
    }
    return child;
  }
}
