import { describe, expect, it } from 'vitest';
import { mergeReturnedPrompts, type QueuedPrompt } from './prompt';

const image = (id: string) => ({ type: 'attachment' as const, id, mimeType: 'image/png' as const });
const returned = (id: string, text: string, attachments?: QueuedPrompt['attachments']) => ({
  id,
  text,
  createdAt: 0,
  updatedAt: 0,
  ...(attachments ? { attachments } : {}),
});

describe('mergeReturnedPrompts', () => {
  it('appends after an existing draft, separated, with the attachments after its own', () => {
    const merged = mergeReturnedPrompts(
      { text: 'my draft\n', attachments: [image('mine')], returnedPromptIds: [] },
      [returned('p1', 'first', [image('a1')]), returned('p2', 'second')]
    );
    expect(merged.text).toBe('my draft\n\nfirst\n\nsecond');
    expect(merged.attachments.map((attachment) => attachment.id)).toEqual(['mine', 'a1']);
    expect(merged.returnedPromptIds).toEqual(['p1', 'p2']);
    expect(merged.added.map((prompt) => prompt.id)).toEqual(['p1', 'p2']);
  });

  it('adds nothing for prompts the draft already holds, so a repeat after a crash is safe', () => {
    const once = mergeReturnedPrompts({ text: '', attachments: [], returnedPromptIds: [] }, [
      returned('p1', 'first'),
    ]);
    const { added: _added, ...draft } = once;
    const again = mergeReturnedPrompts({ ...draft, text: 'first, edited' }, [
      returned('p1', 'first'),
      returned('p2', 'second'),
    ]);
    expect(again.text).toBe('first, edited\n\nsecond');
    expect(again.returnedPromptIds).toEqual(['p1', 'p2']);
    expect(mergeReturnedPrompts(draft, [returned('p1', 'first')]).text).toBe('first');
  });
});
