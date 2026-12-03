import { z } from 'zod';
import { promptAttachmentSchema } from './attachments';
import type { PromptAttachment } from './attachments';
export type { PromptAttachment } from './attachments';

export const promptInputSchema = z.object({
  text: z.string(),
  hiddenContext: z.string().optional(),
  attachments: z.array(promptAttachmentSchema).optional(),
});
export type PromptInput = z.infer<typeof promptInputSchema>;

export const queuedPromptSchema = promptInputSchema.extend({
  /** Runtime-generated id used for queue removal and stable UI keys. */
  id: z.string(),
  /** Epoch ms when this prompt entered the runtime queue/model. */
  createdAt: z.number(),
  /** Epoch ms when queued prompt content or attachments were last edited. */
  updatedAt: z.number(),
});
export type QueuedPrompt = z.infer<typeof queuedPromptSchema>;

// Providers replay every prompt block as user text on session/load, so hidden context is sent as
// its own marked block and transcript decoding drops chunks that are exactly one such block.
// Matching the whole chunk (not a pattern inside it) means marker text inside the context, or in
// what the user typed, can neither end the block early nor erase visible text.
const HIDDEN_CONTEXT_OPEN = '<emdash-hidden-context>\n';
const HIDDEN_CONTEXT_CLOSE = '\n</emdash-hidden-context>';

export function wrapHiddenContext(text: string): string {
  return `${HIDDEN_CONTEXT_OPEN}${text}${HIDDEN_CONTEXT_CLOSE}`;
}

export function isHiddenContextBlock(text: string): boolean {
  return text.startsWith(HIDDEN_CONTEXT_OPEN) && text.endsWith(HIDDEN_CONTEXT_CLOSE);
}

/** A composer draft that can hold returned prompts (`SessionState.returnedPrompts`). */
export type DraftWithReturnedPrompts = {
  text: string;
  attachments: readonly PromptAttachment[];
  /** Returned prompts whose text this draft already holds. */
  returnedPromptIds: readonly string[];
};

/**
 * The client half of `takeReturnedPrompts`: appends the returned prompts this draft does not
 * hold yet after its text (blank-line separated) and their attachments after its own, and
 * records their ids. Save the result before taking the prompts from the runtime: a prompt is
 * then never in neither place, and merging the same list again adds nothing.
 */
export function mergeReturnedPrompts(
  draft: DraftWithReturnedPrompts,
  returned: readonly QueuedPrompt[]
): DraftWithReturnedPrompts & { added: QueuedPrompt[] } {
  const held = new Set(draft.returnedPromptIds);
  const added = returned.filter((prompt) => !held.has(prompt.id));
  if (added.length === 0) return { ...draft, added };
  const attachmentIds = new Set(draft.attachments.map((attachment) => attachment.id));
  const attachments = [...draft.attachments];
  for (const attachment of added.flatMap((prompt) => prompt.attachments ?? [])) {
    if (attachmentIds.has(attachment.id)) continue;
    attachmentIds.add(attachment.id);
    attachments.push(attachment);
  }
  return {
    text: [draft.text.trimEnd(), ...added.map((prompt) => prompt.text)]
      .filter((part) => part.trim() !== '')
      .join('\n\n'),
    attachments,
    returnedPromptIds: [...draft.returnedPromptIds, ...added.map((prompt) => prompt.id)],
    added,
  };
}
