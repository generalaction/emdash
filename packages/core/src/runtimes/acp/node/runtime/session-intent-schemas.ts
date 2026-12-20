import { z } from 'zod';
import {
  promptAttachmentSchema,
  type QueuedPrompt,
  sessionConfigStateSchema,
  sessionMcpServerSchema,
  sessionUsageSchema,
} from '#runtimes/acp/api';

const retainedConfiguredSchema = z.object({
  options: z.record(z.string(), z.union([z.string(), z.boolean()])).optional(),
});

const retainedPresentationSchema = z.object({
  configured: retainedConfiguredSchema,
  lastKnownCapabilities: sessionConfigStateSchema,
  lastKnownMcpServers: z.array(sessionMcpServerSchema),
  lastKnownUsage: sessionUsageSchema.nullable(),
  observedAt: z.number().int().nullable(),
});

/**
 * The held-prompt fields that survive a restart: the composer restores exact text and attachment
 * references, and removes each prompt by id. `hiddenContext` (issue bodies, draft review
 * comments) never reaches this shape: the composer cannot restore it, so writing it would leave
 * unrecoverable data in the intent file.
 */
export const persistedHeldPromptSchema = z.object({
  id: z.string(),
  text: z.string(),
  attachments: z.array(promptAttachmentSchema).optional(),
});

export type PersistedHeldPrompt = z.infer<typeof persistedHeldPromptSchema>;

export function persistedHeldPrompts(prompts: readonly QueuedPrompt[]): PersistedHeldPrompt[] {
  return prompts.map((prompt) => ({
    id: prompt.id,
    text: prompt.text,
    ...(prompt.attachments?.length ? { attachments: [...prompt.attachments] } : {}),
  }));
}

export const persistedIntentV1Schema = z.object({
  version: z.literal('1'),
  conversationId: z.string(),
  providerId: z.string(),
  cwd: z.string(),
  sessionId: z.string().nullable(),
  unstarted: z.boolean().optional(),
  initialQueueConsumed: z.boolean().optional(),
  configured: retainedConfiguredSchema,
  presentation: retainedPresentationSchema,
  /**
   * Prompts the agent exited without getting, held in memory until the composer takes them back,
   * in the order they were queued. Absent when none are held. A restart publishes them as
   * returned prompts again, so an agent exit followed by an app quit loses nothing.
   */
  heldPrompts: z.array(persistedHeldPromptSchema).optional(),
});
