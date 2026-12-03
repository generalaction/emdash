import { defineContract, fallible, liveLog, liveModel, liveState } from '@emdash/wire/rpc';
import { z } from 'zod';
import { terminalStateSchema } from '#runtimes/acp/api/models';
import { agentStateSchema } from '#runtimes/acp/api/models/agents';
import {
  sessionConfigStateSchema,
  sessionMcpServerSchema,
  sessionUsageSchema,
} from '#runtimes/acp/api/models/config';
import { planStateSchema } from '#runtimes/acp/api/models/plan';
import { sessionStateSchema, sessionSummarySchema } from '#runtimes/acp/api/models/session';
import { transcriptSubagentSchema } from '#runtimes/acp/api/models/turns/subagents';
import {
  acpCancelTurnErrorSchema,
  acpChangeQueuePromptOrderErrorSchema,
  acpDeleteQueuedPromptErrorSchema,
  acpTakeReturnedPromptsErrorSchema,
  acpEditQueuedPromptErrorSchema,
  acpExportRawLogErrorSchema,
  acpExportTranscriptErrorSchema,
  acpLaunchErrorSchema,
  acpLoadHistoryErrorSchema,
  acpResolvePermissionErrorSchema,
  acpSendPromptErrorSchema,
  acpSetOptionErrorSchema,
  acpStartErrorSchema,
  acpTerminateErrorSchema,
} from './errors';
import {
  acpStartInputSchema,
  acpSessionStartModeSchema,
  cancelTurnCommandSchema,
  changeQueuePromptOrderCommandSchema,
  deleteQueuedPromptCommandSchema,
  takeReturnedPromptsCommandSchema,
  editQueuedPromptCommandSchema,
  exportAcpTranscriptCommandSchema,
  exportRawAcpLogCommandSchema,
  historyPageInputSchema,
  historyPageSchema,
  resolvePermissionCommandSchema,
  sendPromptCommandSchema,
  sendPromptResponseSchema,
  setOptionCommandSchema,
  setOptionResultSchema,
  terminateCommandSchema,
} from './schemas';

const startSessionResultSchema = z.object({
  sessionId: z.string(),
});
const sessionKeySchema = z.object({ conversationId: z.string() });
const subagentKeySchema = z.object({ conversationId: z.string(), sessionId: z.string() });
const terminalOutputKeySchema = z.object({ terminalId: z.string() });

export const acpApiContract = defineContract({
  attach: fallible({
    input: acpStartInputSchema,
    data: z.object({ sessionId: z.string().nullable() }),
    error: acpStartErrorSchema,
  }),
  startSession: fallible({
    input: acpStartInputSchema.extend({ mode: acpSessionStartModeSchema }),
    data: startSessionResultSchema,
    error: acpLaunchErrorSchema,
  }),
  /**
   * Terminates any active process and removes the persisted active intent — the session no
   * longer auto-resumes across daemon restarts. The conversation record stays resumable
   * manually.
   */
  terminate: fallible({
    input: terminateCommandSchema,
    error: acpTerminateErrorSchema,
  }),
  sendPrompt: fallible({
    input: sendPromptCommandSchema,
    data: sendPromptResponseSchema,
    error: acpSendPromptErrorSchema,
  }),
  editQueuedPrompt: fallible({
    input: editQueuedPromptCommandSchema,
    error: acpEditQueuedPromptErrorSchema,
  }),
  deleteQueuedPrompt: fallible({
    input: deleteQueuedPromptCommandSchema,
    error: acpDeleteQueuedPromptErrorSchema,
  }),
  /** The client holds these returned prompts (in its composer): forget them. */
  takeReturnedPrompts: fallible({
    input: takeReturnedPromptsCommandSchema,
    error: acpTakeReturnedPromptsErrorSchema,
  }),
  changeQueuePromptOrder: fallible({
    input: changeQueuePromptOrderCommandSchema,
    error: acpChangeQueuePromptOrderErrorSchema,
  }),
  cancelTurn: fallible({
    input: cancelTurnCommandSchema,
    error: acpCancelTurnErrorSchema,
  }),
  setOption: fallible({
    input: setOptionCommandSchema,
    data: setOptionResultSchema,
    error: acpSetOptionErrorSchema,
  }),
  resolvePermission: fallible({
    input: resolvePermissionCommandSchema,
    error: acpResolvePermissionErrorSchema,
  }),
  exportAcpTranscript: fallible({
    input: exportAcpTranscriptCommandSchema,
    data: z.object({ transcript: z.string() }),
    error: acpExportTranscriptErrorSchema,
  }),
  exportRawAcpLog: fallible({
    input: exportRawAcpLogCommandSchema,
    data: z.object({ log: z.string() }),
    error: acpExportRawLogErrorSchema,
  }),

  loadHistory: fallible({
    input: historyPageInputSchema,
    data: historyPageSchema,
    error: acpLoadHistoryErrorSchema,
  }),
  sessions: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: z.record(z.string(), sessionSummarySchema) }),
    },
  }),
  session: liveModel({
    key: sessionKeySchema,
    states: {
      state: liveState({ data: sessionStateSchema }),
      config: liveState({ data: sessionConfigStateSchema }),
      usage: liveState({ data: sessionUsageSchema.nullable() }),
      plan: liveState({ data: planStateSchema.nullable() }),
      agents: liveState({ data: z.array(agentStateSchema) }),
      terminals: liveState({ data: z.array(terminalStateSchema) }),
      mcpServers: liveState({ data: z.array(sessionMcpServerSchema) }),
    },
  }),
  /**
   * A subagent (ACP child session `sessionId`) of a conversation, as a read-only session:
   * its live transcript position and whether it is working, its own config (model, thinking),
   * and its row in the transcript that announced it (title, run state, start and end).
   * Its committed turns come from `loadHistory` with `subagentSessionId`.
   */
  subagent: liveModel({
    key: subagentKeySchema,
    states: {
      state: liveState({ data: sessionStateSchema }),
      config: liveState({ data: sessionConfigStateSchema }),
      info: liveState({ data: transcriptSubagentSchema.nullable() }),
    },
  }),
  terminalOutput: liveLog({ key: terminalOutputKeySchema }),
});

export type AcpApiContract = typeof acpApiContract;
