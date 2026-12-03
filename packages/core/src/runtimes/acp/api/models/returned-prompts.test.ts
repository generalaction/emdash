import { describe, expect, it } from 'vitest';
import { appendReturnedPrompts } from './prompt';
import { sessionStateSchema } from './session';

const returned = (id: string, text: string) => ({ id, text, createdAt: 0, updatedAt: 0 });

describe('appendReturnedPrompts', () => {
  it('appends in order after an existing draft, blank-line separated', () => {
    const { text, added } = appendReturnedPrompts('my draft\n', [
      returned('p1', 'first'),
      returned('p2', 'second'),
    ]);
    expect(text).toBe('my draft\n\nfirst\n\nsecond');
    expect(added.map((prompt) => prompt.id)).toEqual(['p1', 'p2']);
  });

  it('does not add a text the draft already holds (the same list again after a reload)', () => {
    const once = appendReturnedPrompts('', [returned('p1', 'first')]).text;
    const again = appendReturnedPrompts(`${once} and more`, [
      returned('p1', 'first'),
      returned('p2', 'second'),
    ]);
    expect(again.text).toBe('first and more\n\nsecond');
  });

  it('adds it again if the user reworded it before such a reload (the remaining duplicate)', () => {
    expect(appendReturnedPrompts('the first, reworded', [returned('p1', 'first!')]).text).toBe(
      'the first, reworded\n\nfirst!'
    );
  });
});

describe('appendReturnedPrompts with identical texts', () => {
  it('returns both of two queued messages with the same text', () => {
    const { text, added } = appendReturnedPrompts('', [
      returned('p1', 'continue'),
      returned('p2', 'continue'),
    ]);
    expect(text).toBe('continue\n\ncontinue');
    expect(added).toHaveLength(2);
  });

  it('adds neither again when both are already in the draft from an earlier hand-back', () => {
    const list = [returned('p1', 'continue'), returned('p2', 'continue')];
    const once = appendReturnedPrompts('', list).text;
    expect(appendReturnedPrompts(once, list).text).toBe(once);
  });

  it('a copy the user typed counts as one of them (what the user gets: one of the two)', () => {
    const list = [returned('p1', 'continue'), returned('p2', 'continue')];
    expect(appendReturnedPrompts('continue', list).text).toBe('continue\n\ncontinue');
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
