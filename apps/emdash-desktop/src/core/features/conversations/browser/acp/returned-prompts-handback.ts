import {
  appendReturnedPrompts,
  type PromptAttachment,
  type QueuedPrompt,
} from '@emdash/core/runtimes/acp/api/client';
import { reaction, runInAction, when, type IReactionDisposer } from 'mobx';

/** The parts of the chat store the hand-back uses. */
export type ReturnedPromptsStore<TDraft> = {
  conversationId: string;
  /** Already installed in the composer by an in-flight closed-tab save. */
  restoredIds?: Set<string>;
  composer: { getText(): string; setText(text: string): void };
  /** The draft text the draft memento saves. */
  draftText: { set(text: string): void };
  clearPendingIfReturned?(prompts: readonly QueuedPrompt[]): void;
  queuedEdit?: {
    read(): { id: string; text: string } | null;
    clear(): void;
  };
  attachmentIds(): string[];
  addAttachments(attachments: PromptAttachment[]): void;
  /** The draft memento, and the value it saves for the draft as it is now. */
  draft: { update(value: TDraft): void; flush(): Promise<void> };
  draftValue(): TDraft;
  /** Observable: the draft is too long to be saved whole. */
  draftExceedsSaveLimit?(): boolean;
  session(): {
    deleteQueuedPrompt(id: string): Promise<{ success: boolean; error?: unknown }>;
  } | null;
  toast: {
    info(title: string, options: { id: string; description: string; duration: number }): unknown;
    error(title: string, error: unknown): void;
  };
};

/**
 * Queued prompts the agent exited without getting come back into the composer, after what is
 * there. Once the draft is saved they are removed from the runtime, which holds them only in
 * memory. One hand-back at a time: removing one republishes the list, and a list published
 * meanwhile is handled once, after it. All of a conversation's notices share one toast.
 */
export function watchReturnedPrompts<TDraft>(
  read: () => readonly QueuedPrompt[] | undefined,
  store: ReturnedPromptsStore<TDraft>
): IReactionDisposer {
  let next: readonly QueuedPrompt[] | null = null;
  let running = false;
  // Removing a prompt republishes the rest with their runtime text. Reuse
  // any recovered edit while its prompt still appears in those snapshots.
  const recoveredEdits = new Map<string, string>();
  const drain = async () => {
    running = true;
    while (next) {
      const returned = next;
      next = null;
      for (const id of recoveredEdits.keys()) {
        if (!returned.some((prompt) => prompt.id === id)) recoveredEdits.delete(id);
      }
      await handBack(returned, store, recoveredEdits);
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

async function handBack<TDraft>(
  returned: readonly QueuedPrompt[],
  store: ReturnedPromptsStore<TDraft>,
  recoveredEdits: Map<string, string>
) {
  if (returned.length === 0) return;
  const edit = store.queuedEdit?.read();
  const editedPrompt = edit && returned.find((prompt) => prompt.id === edit.id);
  if (editedPrompt && (edit.text.trim() || editedPrompt.attachments?.length)) {
    recoveredEdits.set(edit.id, edit.text);
  }

  const prompts = returned
    .filter((prompt) => !store.restoredIds?.has(prompt.id))
    .map((prompt) => {
      const text = recoveredEdits.get(prompt.id);
      return text === undefined ? prompt : { ...prompt, text };
    });
  const draft = { text: store.composer.getText(), attachmentIds: store.attachmentIds() };
  const { text, attachments, added } = appendReturnedPrompts(draft, prompts);
  runInAction(() => {
    store.clearPendingIfReturned?.(returned);
    if (added.length > 0) {
      if (text !== draft.text) store.composer.setText(text);
      store.draftText.set(text);
      store.addAttachments(attachments);
    }
    if (editedPrompt) store.queuedEdit?.clear();
  });
  if (added.length > 0) {
    notifyReturnedPrompts(store.toast.info, store.conversationId, added.length);
  }
  try {
    // A message leaves the runtime only once the draft holding all it carried has been written:
    // write it here and wait, rather than rely on the draft's delayed autosave (a clean draft's
    // flush writes nothing). If the write fails, the runtime keeps them.
    store.draft.update(store.draftValue());
    await store.draft.flush();
    if (store.draftExceedsSaveLimit?.()) {
      store.toast.error('Returned messages could not be saved in full', {
        message: 'The draft is too long. Copy the text before closing this chat or quitting.',
      });
    }
    // The runtime keeps them until the user has sent or shortened the draft. Holding this
    // hand-back open also keeps later snapshots from adding or reporting them again. The draft
    // can grow during a save, so check after each one.
    while (store.draftExceedsSaveLimit?.()) {
      await when(() => !store.draftExceedsSaveLimit?.());
      store.draft.update(store.draftValue());
      await store.draft.flush();
    }
    const session = store.session();
    for (const prompt of session ? returned : []) {
      const result = await session!.deleteQueuedPrompt(prompt.id);
      if (!result.success)
        return store.toast.error('Failed to update queued messages', result.error);
      store.restoredIds?.delete(prompt.id);
    }
  } catch (error) {
    store.toast.error('Failed to update queued messages', error);
  }
}

export function notifyReturnedPrompts(
  info: ReturnedPromptsStore<unknown>['toast']['info'],
  conversationId: string,
  count: number
) {
  const single = count === 1;
  info(`The agent stopped before answering your ${single ? 'message' : 'messages'}`, {
    id: `returned-${conversationId}`,
    description: single ? 'It is back in the message box.' : 'They are back in the message box.',
    duration: 8_000,
  });
}
