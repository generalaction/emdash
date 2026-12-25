import type { PromptAttachment, QueuedPrompt } from '@emdash/core/runtimes/acp/api/client';
import { observable, runInAction } from 'mobx';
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
  options: { draft?: string; session?: boolean; onSave?: () => void; writeFails?: boolean } = {}
) {
  const published = observable.box<QueuedPrompt[] | undefined>(list);
  const composer = { text: options.draft ?? '' };
  const draftText = observable.box(options.draft ?? '');
  // Like the draft memento: \`flush\` writes only a value given to \`update\` (its own autoPersist
  // reaction is left out: the delayed write it schedules may never happen), and can fail.
  let dirty: string | null = null;
  const saved = { text: options.draft ?? '' };
  const memento = {
    update: (value: string) => {
      dirty = value;
    },
    flush: vi.fn(async () => {
      options.onSave?.();
      if (dirty === null) return;
      if (options.writeFails) throw new Error('disk full');
      saved.text = dirty;
      dirty = null;
    }),
  };
  const attachments: PromptAttachment[] = [];
  const toasts: Array<{ title: string; id: string; description: string; duration?: number }> = [];
  const errors: unknown[] = [];
  const deleteQueuedPrompt = vi.fn(async (id: string) => {
    runInAction(() => published.set((published.get() ?? []).filter((prompt) => prompt.id !== id)));
    return { success: true };
  });
  const store: ReturnedPromptsStore<string> = {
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
    draft: memento,
    draftValue: () => draftText.get(),
    session: () => (options.session === false ? null : { deleteQueuedPrompt }),
    toast: {
      info: (title, toastOptions) => toasts.push({ title, ...toastOptions }),
      error: (_title, error) => errors.push(error),
    },
  };
  return {
    published,
    composer,
    draftText,
    saved,
    memento,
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
  it.each([
    { edit: '', attachments: [], recovered: 'original' },
    { edit: ' \n ', attachments: [], recovered: 'original' },
    { edit: '', attachments: [image('file')], recovered: '' },
  ])('recovers cleared edits without losing text-only prompts (%j)', async (test) => {
    const w = world([returned('p1', 'original', test.attachments)]);
    const clear = vi.fn();
    w.store.queuedEdit = { read: () => ({ id: 'p1', text: test.edit }), clear };
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await idle(w);
    expect(w.saved.text).toBe(test.recovered);
    expect(w.attachments).toEqual(test.attachments);
    expect(clear).toHaveBeenCalledOnce();
    expect(w.toasts).toHaveLength(1);
    dispose();
  });

  it('keeps returned prompts when the draft exceeds the save limit', async () => {
    const w = world([returned('p1', 'direct message')], { draft: 'long draft' });
    w.store.draftExceedsSaveLimit = () => w.draftText.get().length > 20;
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await vi.waitFor(() => expect(w.errors).toHaveLength(1));
    expect(w.composer.text).toBe('long draft\n\ndirect message');
    expect(w.deleteQueuedPrompt).not.toHaveBeenCalled();

    // Another snapshot neither repeats the error nor removes them.
    runInAction(() => w.published.set([returned('p1', 'direct message')]));
    await settle();
    expect(w.errors).toHaveLength(1);
    expect(w.deleteQueuedPrompt).not.toHaveBeenCalled();

    // Sent: the runtime can let go, and the text does not come back.
    w.composer.text = '';
    runInAction(() => w.draftText.set(''));
    await idle(w);
    expect(w.deleteQueuedPrompt).toHaveBeenCalledOnce();
    expect(w.composer.text).toBe('');
    dispose();
  });

  it('still brings back later prompts while the draft is too long to save', async () => {
    const w = world([returned('p1', 'direct message')], { draft: 'long draft' });
    w.store.draftExceedsSaveLimit = () => w.draftText.get().length > 20;
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await vi.waitFor(() => expect(w.errors).toHaveLength(1));

    runInAction(() =>
      w.published.set([returned('p1', 'direct message'), returned('p2', 'and another')])
    );
    await vi.waitFor(() =>
      expect(w.composer.text).toBe('long draft\n\ndirect message\n\nand another')
    );
    await vi.waitFor(() => expect(w.errors).toHaveLength(2));
    expect(w.deleteQueuedPrompt).not.toHaveBeenCalled();

    w.composer.text = '';
    runInAction(() => w.draftText.set(''));
    await idle(w);
    expect(w.deleteQueuedPrompt.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2']);
    expect(w.composer.text).toBe('');
    dispose();
  });

  it('keeps returned prompts when the draft grows too long again during the save', async () => {
    const w = world([returned('p1', 'direct message')], { draft: 'long draft' });
    w.store.draftExceedsSaveLimit = () => w.draftText.get().length > 20;
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await vi.waitFor(() => expect(w.errors).toHaveLength(1));

    const flush = w.memento.flush.getMockImplementation()!;
    w.memento.flush.mockImplementationOnce(async () => {
      await flush();
      runInAction(() => w.draftText.set('a pasted text that is too long'));
    });
    runInAction(() => w.draftText.set('short'));
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(w.deleteQueuedPrompt).not.toHaveBeenCalled();
    expect(w.errors).toHaveLength(1);

    runInAction(() => w.draftText.set('short'));
    await idle(w);
    expect(w.deleteQueuedPrompt).toHaveBeenCalledOnce();
    dispose();
  });

  it('explains a single refused send without implying it was queued', async () => {
    const w = world([returned('p1', 'direct message')]);
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await idle(w);
    expect(w.toasts).toEqual([
      {
        title: 'The agent stopped before answering your message',
        description: 'It is back in the message box.',
        id: 'returned-conv-1',
        duration: 8_000,
      },
    ]);
    dispose();
  });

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
      {
        title: 'The agent stopped before answering your messages',
        description: 'They are back in the message box.',
        id: 'returned-conv-1',
        duration: 8_000,
      },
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
    expect(w.saved.text).toBe('first'); // what was typed later is saved by the draft's own autosave
    expect(w.draftText.get()).toBe('first\n\nand this');
    expect(w.deleteQueuedPrompt).toHaveBeenCalledWith('p1');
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

describe('removal waits for the draft that holds them to be written', () => {
  it('from a clean draft, writes the draft itself before removing them', async () => {
    const w = world([returned('p1', 'first')]);
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await idle(w);
    expect(w.saved.text).toBe('first');
    dispose();
  });

  it('if the draft cannot be written, nothing is removed from the runtime', async () => {
    const w = world([returned('p1', 'first'), returned('p2', 'second')], { writeFails: true });
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await vi.waitFor(() => expect(w.errors).toHaveLength(1));
    expect(w.deleteQueuedPrompt).not.toHaveBeenCalled();
    expect(w.published.get()?.map((prompt) => prompt.id)).toEqual(['p1', 'p2']);
    dispose();
  });

  it('a message whose text the draft holds still brings its image, without its text twice', async () => {
    const w = world([returned('p1', 'continue', [image('a1')])], { draft: 'continue' });
    const dispose = watchReturnedPrompts(() => w.published.get(), w.store);
    await idle(w);
    expect(w.saved.text).toBe('continue');
    expect(w.attachments.map((attachment) => attachment.id)).toEqual(['a1']);
    dispose();
  });
});
