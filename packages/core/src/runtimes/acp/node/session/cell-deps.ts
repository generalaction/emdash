import type { Logger } from '@emdash/shared/logger';
import type { PromptAttachment, QueuedPrompt } from '#runtimes/acp/api';
import type { SubagentTranscriptRoute } from '#runtimes/acp/api/reducer/subagent-transcripts';
import type { AcpAgentApi, IAcpBehavior } from '#services/agent-plugins/api/plugins';

export interface ResolvedPromptAttachment {
  data: string;
  mimeType: string;
}

export type ResolvePromptAttachment = (
  conversationId: string,
  attachment: PromptAttachment
) => Promise<ResolvedPromptAttachment>;

export interface SessionCellCallbacks {
  onSessionStateChanged?: () => void;
  onTranscriptChanged?: () => void;
  /** The transcript of subagent (child session) `sessionId` changed. */
  onSubagentTranscriptChanged?: (sessionId: string) => void;
  onClosed?: (exitCode: number | null) => void;
  onAgentEvent?: (phase: 'start' | 'stop' | 'error') => void;
  onSendQueuedPrompt?: (prompt: QueuedPrompt) => void;
}

export interface SessionCellDeps {
  conversationId: string;
  providerId: string;
  acpSessionId: string;
  agent: AcpAgentApi;
  isSessionNotFound?: IAcpBehavior['isSessionNotFound'];
  isPromptSessionTerminated?: IAcpBehavior['isPromptSessionTerminated'];
  resolveAttachment: ResolvePromptAttachment;
  logger: Logger;
  childTranscriptRoute?: (sessionId: string) => SubagentTranscriptRoute | undefined;
  callbacks?: SessionCellCallbacks;
}

export interface SessionPromptResult {
  queued: boolean;
}

export interface PromptAcceptance {
  id: string;
  onAccepted(result: SessionPromptResult): void;
  resolvedAttachments: readonly ResolvedPromptAttachment[];
}
