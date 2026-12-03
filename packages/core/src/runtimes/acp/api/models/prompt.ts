import { z } from 'zod';
import { promptAttachmentSchema } from './attachments';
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

/**
 * Appends returned prompts (`SessionState.returnedPrompts`) after a composer draft, blank-line
 * separated. After a reload between saving the draft and removing them from the runtime, the
 * same list arrives again: a prompt is skipped only if the draft holds its paragraphs, whole and
 * in a row, not already claimed by another prompt of this list, or, without text, holds all its
 * attachments. When in doubt it is added: a visible duplicate, never a silent drop.
 */
export function appendReturnedPrompts(
  draft: { text: string; attachmentIds: readonly string[] },
  returned: readonly QueuedPrompt[]
): { text: string; added: QueuedPrompt[] } {
  const split = (text: string) => text.split(/\n\s*\n/).map((part) => part.trim());
  const paragraphs = split(draft.text);
  const added = returned.filter((prompt) => {
    if (prompt.text.trim() === '') {
      const ids = (prompt.attachments ?? []).map((attachment) => attachment.id);
      return ids.length === 0 || !ids.every((id) => draft.attachmentIds.includes(id));
    }
    const own = split(prompt.text);
    const at = paragraphs.findIndex((_, i) => own.every((part, j) => paragraphs[i + j] === part));
    if (at >= 0) paragraphs.splice(at, own.length);
    return at < 0;
  });
  if (added.length === 0) return { text: draft.text, added };
  const parts = [draft.text.trimEnd(), ...added.map((prompt) => prompt.text)];
  return { text: parts.filter((part) => part.trim() !== '').join('\n\n'), added };
}
