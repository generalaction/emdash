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

/**
 * Appends returned prompts (`SessionState.returnedPrompts`) after a composer draft, blank-line
 * separated, and lists their attachments the draft lacks (by id, whatever the text). After a
 * reload between saving the draft and removing them from the runtime, the same list arrives
 * again: a prompt's text is skipped only if the draft holds its paragraphs, whole and in a row,
 * not already claimed by another prompt of this list. When in doubt the text is added: a visible
 * duplicate, never a silent drop. `added` lists the prompts that brought anything.
 */
export function appendReturnedPrompts(
  draft: { text: string; attachmentIds: readonly string[] },
  returned: readonly QueuedPrompt[]
): { text: string; attachments: PromptAttachment[]; added: QueuedPrompt[] } {
  const split = (text: string) => text.split(/\n\s*\n/).map((part) => part.trim());
  const paragraphs = split(draft.text);
  const claimed: boolean[] = paragraphs.map(() => false);
  const have = new Set(draft.attachmentIds);
  const texts: string[] = [];
  const attachments: PromptAttachment[] = [];
  const added = returned.filter((prompt) => {
    const missing = (prompt.attachments ?? []).filter((attachment) => !have.has(attachment.id));
    for (const attachment of missing) have.add(attachment.id);
    attachments.push(...missing);
    if (prompt.text.trim() === '') return missing.length > 0;
    const own = split(prompt.text);
    // Paragraphs keep their places and are only marked claimed, so a match is always a run of
    // paragraphs that really were next to each other in the draft.
    const at = paragraphs.findIndex((_, i) =>
      own.every((part, j) => paragraphs[i + j] === part && !claimed[i + j])
    );
    if (at >= 0) own.forEach((_, j) => (claimed[at + j] = true));
    else texts.push(prompt.text);
    return at < 0 || missing.length > 0;
  });
  if (texts.length === 0) return { text: draft.text, attachments, added };
  const parts = [draft.text.trimEnd(), ...texts];
  return { text: parts.filter((part) => part.trim() !== '').join('\n\n'), attachments, added };
}
