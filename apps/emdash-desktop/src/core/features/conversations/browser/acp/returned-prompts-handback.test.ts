import type { PromptAttachment, QueuedPrompt } from '@emdash/core/runtimes/acp/api/client';
import { observable, reaction, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import { watchReturnedPrompts, type ReturnedPromptsStore } from './returned-prompts-handback';

const image = (id: string) => ({ type: 'attachment' as const, id, mimeType: 'image/png' as const });
const returned = (id: string, text: string, attachments?: PromptAttachment[]): QueuedPrompt => ({
  id,
  text,
  createdAt: 0,
  updatedAt: 0,
  ...(attachments ? { attachments } : {}),
});

/**
 * The parts of the chat store the hand-back uses. The draft memento saves `draftText` (not the
 * composer), and the runtime republishes the shrinking list on every removal, as it does.
 */
function world(
  list: QueuedPrompt[],
  options: { draft?: string; session?: boolean; onSave?: () => void } = {}
) {
  const published = observable.box<QueuedPrompt[] | undefined>(list);
  const composer = { text: options.draft ?? '' };
  const draftText = observable.box(options.draft ?? '');
  // Like the draft memento's autoPersist: a separate reaction marks the draft to save, and the
  // save (flush) writes only what it has been given.
  let toSave = options.draft ?? '';
  reaction(
    () => draftText.get(),
    (text) => {
      toSave = text;
    }
  );
  const saved = { text: options.draft ?? '' };
  const attachments: PromptAttachment[] = [];
  const toasts: Array<{ title: string; id: string }> = [];
  const errors: unknown[] = [];
  const deleteQueuedPrompt = vi.fn(async (id: string) => {
    runInAction(() => published.set((published.get() ?? []).filter((prompt) => prompt.id !== id)));
    return { success: true };
  });
  const store: ReturnedPromptsStore = {
    conversationId: 'conv-1',
    composer: {
      getText: () => composer.text,
      setText: (text) => {
        composer.text = text;
      },
    },
    draftText: { set: (text) => draftText.set(text) },
    attachmentIds: () => attachments.map((attachment) => attachment.id),
    addAttachments: (added) => attachments.push(...added),
    save: async () => {
      options.onSave?.();
      saved.text = toSave;
    },
    session: () => (options.session === false ? null : { deleteQueuedPrompt }),
    toast: {
      info: (title, toastOptions) => toasts.push({ title, id: toastOptions.id }),
      error: (_title, error) => errors.push(error),
    },
  };
  return {
    published,
    composer,
    draftText,
    saved,
    attachments,
    toasts,
    errors,
    deleteQueuedPrompt,
    store,
  };
}

const settle = () => vi.waitFor(() => {});
async function idle(w: ReturnType<typeof world>) {
  await vi.waitFor(() => expect(w.published.get() ?? []).toEqual([]));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe('watchReturnedPrompts', () => {
  it('appends after the draft, saves the draft text, removes each once, one notice', async () => {
    const w = world([returned('p1', 'first', [image('a1')]), returned('p2', 'second')], {
      draft: 'my draft',
    });
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await idle(w);
    expect(w.saved.text).toBe('my draft\n\nfirst\n\nsecond');
    expect(w.attachments.map((attachment) => attachment.id)).toEqual(['a1']);
    expect(w.deleteQueuedPrompt.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2']);
    expect(w.toasts).toEqual([
      { title: 'The agent stopped before answering your queued messages', id: 'returned-conv-1' },
    ]);
    dispose();
  });

  it('one hand-back at a time: two image-only messages give one notice and one removal each', async () => {
    const w = world([returned('p1', '', [image('a1')]), returned('p2', '', [image('a2')])]);
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await idle(w);
    expect(w.deleteQueuedPrompt.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2']);
    expect(w.toasts).toHaveLength(1);
    dispose();
  });

  it('a reload between saving and removing does not add them twice', async () => {
    const w = world([returned('p1', 'continue'), returned('p2', 'continue')], {
      draft: 'continue\n\ncontinue', // saved before the reload
    });
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await idle(w);
    expect(w.saved.text).toBe('continue\n\ncontinue');
    expect(w.toasts).toEqual([]);
    dispose();
  });

  it('a chat deleted during the hand-back is reported, not thrown, and the draft is kept', async () => {
    const w = world([returned('p1', 'first')]);
    w.deleteQueuedPrompt.mockRejectedValueOnce(new Error("Conversation 'conv-1' was not found"));
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await vi.waitFor(() => expect(w.errors).toHaveLength(1));
    expect(w.saved.text).toBe('first');
    dispose();
  });

  it('keeps what the user types while the draft is being saved', async () => {
    const w = world([returned('p1', 'first')], {
      onSave: () => {
        runInAction(() => w.draftText.set(`${w.draftText.get()}\n\nand this`));
      },
    });
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await idle(w);
    expect(w.saved.text).toBe('first\n\nand this');
    dispose();
  });

  it('without a session it fills the draft and leaves the runtime list for later', async () => {
    const w = world([returned('p1', 'first')], { session: false });
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await vi.waitFor(() => expect(w.saved.text).toBe('first'));
    await settle();
    expect(w.deleteQueuedPrompt).not.toHaveBeenCalled();
    expect(w.errors).toEqual([]);
    expect(w.published.get()).toHaveLength(1);
    dispose();
  });

  it('a message found unsent later updates the same notice instead of adding one', async () => {
    const w = world([returned('p2', 'second')]);
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await idle(w);
    runInAction(() => w.published.set([returned('p1', 'first')]));
    await idle(w);
    expect(new Set(w.toasts.map((toast) => toast.id)).size).toBe(1);
    expect(w.saved.text).toBe('second\n\nfirst'); // the stated order limit past the 500 ms wait
    dispose();
  });
});
