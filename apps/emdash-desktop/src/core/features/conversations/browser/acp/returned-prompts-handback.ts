import {
  appendReturnedPrompts,
  type PromptAttachment,
  type QueuedPrompt,
} from '@emdash/core/runtimes/acp/api/client';
import { reaction, runInAction, type IReactionDisposer } from 'mobx';

/** The parts of the chat store the hand-back uses. */
export type ReturnedPromptsStore = {
  conversationId: string;
  composer: { getText(): string; setText(text: string): void };
  /** The draft text the draft memento saves. */
  draftText: { set(text: string): void };
  attachmentIds(): string[];
  addAttachments(attachments: PromptAttachment[]): void;
  /** Saves the draft (the memento flush). */
  save(): Promise<void>;
  session(): {
    deleteQueuedPrompt(id: string): Promise<{ success: boolean; error?: unknown }>;
  } | null;
  toast: {
    info(title: string, options: { id: string; description: string }): unknown;
    error(title: string, error: unknown): void;
  };
};

/**
 * Queued prompts the agent exited without getting come back into the composer, after what is
 * there. Once the draft is saved they are removed from the runtime, which holds them only in
 * memory. One hand-back at a time: removing one republishes the list, and a list published
 * meanwhile is handled once, after it. All of a conversation's notices share one toast.
 */
export function watchReturnedPrompts(
  read: () => readonly QueuedPrompt[] | undefined,
  store: ReturnedPromptsStore
): IReactionDisposer {
  let next: readonly QueuedPrompt[] | null = null;
  let running = false;
  const drain = async () => {
    running = true;
    // Outside this reaction, so the draft's own save reaction sees the text before the flush.
    await Promise.resolve();
    while (next) {
      const returned = next;
      next = null;
      await handBack(returned, store);
    }
    running = false;
  };
  return reaction(
    read,
    (returned) => {
      next = returned ?? [];
      if (!running) void drain();
    },
    { fireImmediately: true }
  );
}

async function handBack(returned: readonly QueuedPrompt[], store: ReturnedPromptsStore) {
  if (returned.length === 0) return;
  const draft = { text: store.composer.getText(), attachmentIds: store.attachmentIds() };
  const { text, added } = appendReturnedPrompts(draft, returned);
  if (added.length > 0) {
    runInAction(() => {
      store.composer.setText(text);
      store.draftText.set(text);
      store.addAttachments(added.flatMap((prompt) => prompt.attachments ?? []));
    });
    store.toast.info('The agent stopped before answering your queued messages', {
      id: `returned-${store.conversationId}`,
      description: 'They are back in the message box.',
    });
  }
  try {
    await store.save();
    const session = store.session();
    for (const prompt of session ? returned : []) {
      const result = await session!.deleteQueuedPrompt(prompt.id);
      if (!result.success)
        return store.toast.error('Failed to update queued messages', result.error);
    }
  } catch (error) {
    store.toast.error('Failed to update queued messages', error);
  }
}
