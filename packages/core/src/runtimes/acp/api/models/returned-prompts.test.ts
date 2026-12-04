import fc from 'fast-check';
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

describe('appendReturnedPrompts matches only what is really in the draft', () => {
  it('a match never joins paragraphs that were not next to each other', () => {
    const list = [returned('p1', 'middle'), returned('p2', 'alpha\n\nomega')];
    const merged = appendReturnedPrompts(
      { text: 'alpha\n\nmiddle\n\nomega', attachmentIds: [] },
      list
    );
    expect(merged.added.map((prompt) => prompt.id)).toEqual(['p2']);
    expect(merged.text).toBe('alpha\n\nmiddle\n\nomega\n\nalpha\n\nomega');
  });

  it('one paragraph is claimed once: two queued "continue" and one typed give one added', () => {
    const list = [returned('p1', 'continue'), returned('p2', 'continue')];
    const merged = appendReturnedPrompts({ text: 'continue', attachmentIds: [] }, list);
    expect(merged.added.map((prompt) => prompt.id)).toEqual(['p2']);
    expect(merged.text).toBe('continue\n\ncontinue');
  });

  it('a skipped message is always whole, in a row, in the draft, on paragraphs no other claimed', () => {
    const word = fc.constantFrom('a', 'b', 'c', 'd');
    // Messages are often taken from the draft's own paragraphs, adjacent or not.
    const scenario = fc.array(word, { minLength: 1, maxLength: 6 }).chain((draftParagraphs) => {
      const picked = fc
        .uniqueArray(fc.nat({ max: draftParagraphs.length - 1 }), { minLength: 1, maxLength: 3 })
        .map((indexes) => indexes.sort((a, b) => a - b).map((at) => draftParagraphs[at]!));
      const message = fc.oneof(picked, fc.array(word, { minLength: 1, maxLength: 3 }));
      return fc.tuple(fc.constant(draftParagraphs), fc.array(message, { maxLength: 5 }));
    });
    fc.assert(
      fc.property(scenario, ([draftParagraphs, messages]) => {
        const list = messages.map((parts, i) => returned(`p${i}`, parts.join('\n\n')));
        const { added } = appendReturnedPrompts(
          { text: draftParagraphs.join('\n\n'), attachmentIds: [] },
          list
        );
        const claimed = new Set<number>();
        for (const [i, parts] of messages.entries()) {
          if (added.some((prompt) => prompt.id === `p${i}`)) continue;
          // Skipped: some run of unclaimed draft paragraphs equals it exactly.
          const at = draftParagraphs.findIndex(
            (_, start) =>
              parts.every((part, j) => draftParagraphs[start + j] === part) &&
              parts.every((_, j) => !claimed.has(start + j))
          );
          expect(at, `${JSON.stringify(parts)} in ${JSON.stringify(draftParagraphs)}`).not.toBe(-1);
          parts.forEach((_, j) => claimed.add(at + j));
        }
      })
    );
  });
});
