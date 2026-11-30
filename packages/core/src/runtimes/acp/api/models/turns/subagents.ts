import { z } from 'zod';

/** A subagent's current work, as its parent reports it (ACP `subagent_update.state`). */
export const subagentRunStateSchema = z.enum(['running', 'requires_action', 'idle', 'unknown']);
export type SubagentRunState = z.infer<typeof subagentRunStateSchema>;

/** How a subagent's last run ended, derived from the `idle` stop reason. */
export const subagentOutcomeSchema = z.enum(['completed', 'failed', 'cancelled']);
export type SubagentOutcome = z.infer<typeof subagentOutcomeSchema>;

/**
 * A subagent announced by the parent session (ACP `subagent_update`). Its own transcript is
 * kept separately, keyed by `sessionId`; this item only marks where the parent announced it
 * and carries the parent's display metadata and the child's latest state.
 */
export const transcriptSubagentSchema = z.object({
  kind: z.literal('subagent-session'),
  id: z.string(),
  seq: z.number().int(),
  /** The child's ACP session id. */
  sessionId: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  state: subagentRunStateSchema,
  outcome: subagentOutcomeSchema.optional(),
  /** Epoch ms of the announcement, or of the start of the latest run after an earlier one ended. */
  startedAt: z.number(),
  /** Epoch ms when the latest run went idle. Absent while running. */
  endedAt: z.number().optional(),
  /**
   * Announced while a load replayed the conversation: `startedAt` and `endedAt` are when it
   * was replayed, not when it ran, so they say nothing about its duration.
   */
  replayed: z.literal(true).optional(),
});
export type TranscriptSubagent = z.infer<typeof transcriptSubagentSchema>;
