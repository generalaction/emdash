import { describe, expect, it } from 'vitest';
import { appendReturnedPrompts } from './prompt';
import { sessionStateSchema } from './session';

const returned = (id: string, text: string) => ({ id, text, createdAt: 0, updatedAt: 0 });

describe('appendReturnedPrompts', () => {
  it('appends in order after an existing draft, blank-line separated', () => {
    const { text, added } = appendReturnedPrompts({ text: 'my draft\n', attachmentIds: [] }, [
      returned('p1', 'first'),
      returned('p2', 'second'),
    ]);
    expect(text).toBe('my draft\n\nfirst\n\nsecond');
    expect(added.map((prompt) => prompt.id)).toEqual(['p1', 'p2']);
  });

  it('does not add a message the draft holds as its own paragraph (the same list after a reload)', () => {
    const once = appendReturnedPrompts({ text: '', attachmentIds: [] }, [
      returned('p1', 'first'),
    ]).text;
    const again = appendReturnedPrompts({ text: `${once}\n\nand more`, attachmentIds: [] }, [
      returned('p1', 'first'),
      returned('p2', 'second'),
    ]);
    expect(again.text).toBe('first\n\nand more\n\nsecond');
  });

  it('adds it again if the user reworded it before such a reload (the remaining duplicate)', () => {
    expect(
      appendReturnedPrompts({ text: 'the first, reworded', attachmentIds: [] }, [
        returned('p1', 'first!'),
      ]).text
    ).toBe('the first, reworded\n\nfirst!');
  });
});

describe('appendReturnedPrompts with identical texts', () => {
  it('returns both of two queued messages with the same text', () => {
    const { text, added } = appendReturnedPrompts({ text: '', attachmentIds: [] }, [
      returned('p1', 'continue'),
      returned('p2', 'continue'),
    ]);
    expect(text).toBe('continue\n\ncontinue');
    expect(added).toHaveLength(2);
  });

  it('adds neither again when both are already in the draft from an earlier hand-back', () => {
    const list = [returned('p1', 'continue'), returned('p2', 'continue')];
    const once = appendReturnedPrompts({ text: '', attachmentIds: [] }, list).text;
    expect(appendReturnedPrompts({ text: once, attachmentIds: [] }, list).text).toBe(once);
  });

  it('a copy the user typed counts as one of them (what the user gets: one of the two)', () => {
    const list = [returned('p1', 'continue'), returned('p2', 'continue')];
    expect(appendReturnedPrompts({ text: 'continue', attachmentIds: [] }, list).text).toBe(
      'continue\n\ncontinue'
    );
  });
});

describe('sessionStateSchema', () => {
  it('carries returned prompts over the Wire', () => {
    const state = {
      lifecycle: 'closed',
      suspended: true,
      activeTurnId: null,
      transcript: null,
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      returnedPrompts: [returned('p1', 'first')],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: false,
      canSubmit: true,
      canCancel: false,
    };
    expect(sessionStateSchema.parse(state).returnedPrompts).toEqual([returned('p1', 'first')]);
  });
});

describe('appendReturnedPrompts never drops a distinct message', () => {
  it.each([
    ['please fix the bug soon', 'fix'],
    ['I ran the tests', 'test'],
    ['look', 'ok'],
    ['discontinue it', 'continue'],
  ])('a draft "%s" does not swallow the queued "%s"', (draft, text) => {
    expect(
      appendReturnedPrompts({ text: draft, attachmentIds: [] }, [returned('p1', text)])
    ).toMatchObject({ text: `${draft}\n\n${text}` });
  });

  it('an image-only message already in the draft (same attachment) is not added again', () => {
    const image = { type: 'attachment' as const, id: 'a1', mimeType: 'image/png' as const };
    const prompt = { ...returned('p1', ''), attachments: [image] };
    expect(appendReturnedPrompts({ text: '', attachmentIds: ['a1'] }, [prompt]).added).toEqual([]);
    expect(appendReturnedPrompts({ text: '', attachmentIds: [] }, [prompt]).added).toEqual([
      prompt,
    ]);
  });
});

describe('appendReturnedPrompts with a message of several paragraphs', () => {
  it('recognises it as a whole after a reload, and still adds a different one', () => {
    const list = [returned('p1', 'first part\n\nsecond part')];
    const once = appendReturnedPrompts({ text: 'mine', attachmentIds: [] }, list).text;
    expect(appendReturnedPrompts({ text: once, attachmentIds: [] }, list).added).toEqual([]);
    expect(
      appendReturnedPrompts({ text: 'first part\n\nother', attachmentIds: [] }, list).added
    ).toEqual(list);
  });
});

describe('appendReturnedPrompts keeps attachments', () => {
  it('brings the image of a message whose text the draft holds, without the text twice', () => {
    const image = { type: 'attachment' as const, id: 'a1', mimeType: 'image/png' as const };
    const prompt = { ...returned('p1', 'continue'), attachments: [image] };
    expect(appendReturnedPrompts({ text: 'continue', attachmentIds: [] }, [prompt])).toEqual({
      text: 'continue',
      attachments: [image],
      added: [prompt],
    });
    expect(
      appendReturnedPrompts({ text: 'continue', attachmentIds: ['a1'] }, [prompt]).added
    ).toEqual([]);
  });
});
