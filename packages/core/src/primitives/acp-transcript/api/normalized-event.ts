import type {
  AvailableCommand,
  SessionConfigOption,
  SessionUpdate,
} from '@agentclientprotocol/sdk';

export type AttachmentRef = {
  id: string;
  name: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
};

export type SessionUsage = {
  contextSize: number;
  contextUsed: number;
  cost: { amount: number; currency: string } | null;
};

export type PlanEntryInput = {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority: 'high' | 'medium' | 'low';
};

export type NormalizedDiff = {
  path: string;
  oldText: string | null;
  newText: string;
};

export type NormalizedToolLocation = {
  path: string;
  line?: number;
};

export type NormalizedToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

// Adapters can interleave individual choices and groups. A restored transcript
// must accept the same catalog as a live update, even though the SDK types
// describe only homogeneous lists.
type SelectConfig = Extract<SessionConfigOption, { type: 'select' }>;
type TranscriptConfigOption =
  | Exclude<SessionConfigOption, SelectConfig>
  | (Omit<SelectConfig, 'options'> & { options: SelectConfig['options'][number][] });

export type NormalizedEvent =
  | { kind: 'mcp_startup_failure'; server: string; error: string }
  | {
      kind: 'notification';
      title: string;
      text: string;
    }
  | {
      kind: 'message';
      promptId?: string;
      role: 'user' | 'assistant';
      messageId: string | null;
      text: string;
      attachments?: AttachmentRef[];
    }
  | {
      kind: 'thinking';
      messageId: string | null;
      text: string;
    }
  | {
      kind: 'tool_call';
      toolCallId: string;
      title: string;
      toolKind: string | null;
      status: NormalizedToolStatus | null;
      parentToolCallId: string | null;
      diffs: NormalizedDiff[];
      locations: NormalizedToolLocation[];
      inputSummary?: string;
      outputText?: string;
      terminalId?: string;
    }
  | {
      kind: 'subagent';
      operation?: 'start' | 'update';
      toolCallId: string;
      title: string;
      status: NormalizedToolStatus | null;
      parentToolCallId: string | null;
      inputSummary?: string;
      background?: boolean;
      agentId?: string;
      outputFile?: string;
    }
  | {
      /**
       * ACP `subagent_update`: the parent announces or patches a child session. Omitted
       * fields are unchanged; `null` clears them.
       */
      kind: 'subagent_session';
      sessionId: string;
      title?: string | null;
      description?: string | null;
      state?: 'running' | 'requires_action' | 'idle' | 'unknown' | null;
      stopReason?: string | null;
    }
  | {
      /** ACP `session_message` / `session_message_chunk`: a message between sessions. */
      kind: 'session_message';
      messageId: string;
      senderSessionId?: string;
      recipientSessionId?: string;
      text: string;
    }
  | {
      kind: 'subagent_update';
      toolCallId?: string;
      agentId?: string;
      status: NormalizedToolStatus;
      summary?: string;
      outputFile?: string;
    }
  | {
      kind: 'search';
      operation?: 'start' | 'update';
      toolCallId: string;
      query: string;
      status: NormalizedToolStatus | null;
      parentToolCallId: string | null;
      matchCount?: number;
    }
  | {
      kind: 'mcp_tool';
      operation?: 'start' | 'update';
      toolCallId: string;
      server?: string;
      tool: string;
      status: NormalizedToolStatus | null;
      parentToolCallId: string | null;
      inputSummary?: string;
    }
  | {
      kind: 'web_fetch';
      operation?: 'start' | 'update';
      toolCallId: string;
      url: string;
      title?: string;
      status: NormalizedToolStatus | null;
      parentToolCallId: string | null;
    }
  | {
      kind: 'tool_update';
      toolCallId: string;
      title?: string | null;
      toolKind?: string | null;
      status?: NormalizedToolStatus | null;
      parentToolCallId: string | null;
      /** Present only when ACP supplied content; an empty array explicitly clears prior diffs. */
      diffs?: NormalizedDiff[];
      /** Present only when ACP supplied locations; an empty array explicitly clears them. */
      locations?: NormalizedToolLocation[];
      inputSummary?: string;
      outputText?: string;
      terminalId?: string;
    }
  | {
      kind: 'plan';
      entries: PlanEntryInput[];
    }
  | {
      kind: 'config';
      options: ReadonlyArray<TranscriptConfigOption>;
    }
  | {
      kind: 'commands';
      commands: ReadonlyArray<AvailableCommand>;
    }
  | {
      kind: 'usage';
      usage: SessionUsage;
    }
  | {
      kind: 'title';
      title: string;
    }
  | { kind: 'ignored' };

/**
 * Where an update came from. `scope` identifies the provider session (or, when replaying a
 * stored transcript, the conversation) so that state a hook keeps per tool call cannot
 * leak between sessions that reuse an id.
 */
export type EnrichContext = { scope: string };

export type EnrichHook = (
  event: NormalizedEvent,
  raw: SessionUpdate,
  context?: EnrichContext
) => NormalizedEvent;
