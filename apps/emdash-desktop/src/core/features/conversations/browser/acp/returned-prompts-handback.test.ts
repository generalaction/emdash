import type { PromptAttachment, QueuedPrompt } from '@emdash/core/runtimes/acp/api/client';
import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import {
  handBackReturnedPrompts,
  watchReturnedPrompts,
  type HandbackComposer,
} from './returned-prompts-handback';

const image = (id: string) => ({ type: 'attachment' as const, id, mimeType: 'image/png' as const });
const returned = (id: string, text: string, attachments?: PromptAttachment[]): QueuedPrompt => ({
  id,
  text,
  createdAt: 0,
  updatedAt: 0,
  ...(attachments ? { attachments } : {}),
});

/** A composer whose draft is written to `saved` only by `save()`, like the memento flush. */
function composer(text = '', onSave?: () => void) {
  const state = { text, attachments: [] as PromptAttachment[], saved: text };
  const c: HandbackComposer = {
    text: () => state.text,
    set: (next, attachments) => {
      state.text = next;
      state.attachments.push(...attachments);
    },
    save: vi.fn(async () => {
      onSave?.();
      state.saved = state.text;
    }),
  };
  return { c, state };
}

const deps = (remove = vi.fn(async (_id: string) => ({ success: true }))) => ({
  remove,
  notify: vi.fn(),
  failed: vi.fn(),
});

describe('handBackReturnedPrompts', () => {
  it('appends after an existing draft with attachments, saves, then removes from the runtime', async () => {
    const { c, state } = composer('my draft');
    const d = deps();
    await handBackReturnedPrompts(
      [returned('p1', 'first', [image('a1')]), returned('p2', 'second')],
      c,
      d
    );
    expect(state.saved).toBe('my draft\n\nfirst\n\nsecond');
    expect(state.attachments.map((attachment) => attachment.id)).toEqual(['a1']);
    expect(d.remove.mock.calls.map(([id]) => id)).toEqual(['p1', 'p2']);
    expect(d.notify).toHaveBeenCalledWith(2);
  });

  it('a reload between saving and removing does not add them twice', async () => {
    const list = [returned('p1', 'continue'), returned('p2', 'continue')];
    const first = composer();
    const reloaded = vi.fn(async () => {
      throw new Error('window reloaded');
    });
    await handBackReturnedPrompts(list, first.c, deps(reloaded));
    // The new window starts from the saved draft; the runtime still has both.
    const again = composer(first.state.saved);
    const d = deps();
    await handBackReturnedPrompts(list, again.c, d);
    expect(again.state.saved).toBe('continue\n\ncontinue');
    expect(d.notify).not.toHaveBeenCalled();
    expect(d.remove).toHaveBeenCalledTimes(2);
  });

  it('does not reject when the chat is deleted during the hand-back', async () => {
    const { c, state } = composer();
    const d = deps(
      vi.fn(async () => {
        throw new Error("Conversation 'x' was not found");
      })
    );
    await expect(handBackReturnedPrompts([returned('p1', 'first')], c, d)).resolves.toBe(undefined);
    expect(state.saved).toBe('first');
    expect(d.failed).toHaveBeenCalledOnce();
  });

  it('keeps what the user types while the hand-back is saving', async () => {
    const typing = composer('', () => {
      typing.state.text += '\n\nand this';
    });
    const d = deps();
    await handBackReturnedPrompts([returned('p1', 'first')], typing.c, d);
    expect(typing.state.saved).toBe('first\n\nand this');
    expect(d.remove).toHaveBeenCalledWith('p1');
  });
});

describe('watchReturnedPrompts', () => {
  it('hands back what the session state already holds and what arrives later', async () => {
    const state = observable.box<QueuedPrompt[] | undefined>([returned('p1', 'first')]);
    const { c, state: draft } = composer();
    const d = deps();
    const dispose = watchReturnedPrompts(() => state.get(), c, d);
    await vi.waitFor(() => expect(d.remove).toHaveBeenCalledWith('p1'));
    runInAction(() => state.set([returned('p2', 'second')]));
    await vi.waitFor(() => expect(d.remove).toHaveBeenCalledWith('p2'));
    expect(draft.saved).toBe('first\n\nsecond');
    dispose();
  });
});
