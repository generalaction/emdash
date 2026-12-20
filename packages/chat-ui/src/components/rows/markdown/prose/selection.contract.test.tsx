import { expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createChatContext, createChatState, createChatView } from '@/index';
import { pf, pline } from './prose.css';
import { srOnly } from '@components/rows/message/message.css';

it.each([
  ['explicit break', 'left  \nright', 'left\nright'],
  ['visual wrap', 'identifier'.repeat(10), 'identifier'.repeat(10)],
  ['list item explicit break', '- left  \n  right', 'left\nright'],
  ['list item visual wrap', `- ${'identifier'.repeat(10)}`, 'identifier'.repeat(10)],
])('preserves selected prose across the %s', async (_, text, expected) => {
  const parent = document.createElement('div');
  parent.style.cssText = 'width:240px;height:400px';
  document.body.append(parent);
  const context = createChatContext();
  const state = createChatState(context);
  state.transcript.history.seed([
    {
      id: 'turn',
      seq: 0,
      initiator: 'agent',
      items: [{ id: 'reply', kind: 'message', seq: 0, role: 'assistant', text }],
    },
  ]);
  const view = createChatView({ context, state, parent, composer: 'slot' });
  const selection = window.getSelection()!;
  try {
    await expect.poll(() => context.measureEpoch()).toBeGreaterThan(0);
    await expect.poll(() => parent.querySelector('[data-block-id="reply#0"]')).toBeTruthy();
    const prose = parent.querySelector('[data-block-id="reply#0"]')!;
    expect(prose.querySelectorAll(`.${pline}`).length).toBeGreaterThan(1);
    const box = prose.getBoundingClientRect();
    const fragments = prose.querySelectorAll(`.${pf}`);
    const first = fragments[0].getBoundingClientRect();
    const last = fragments[fragments.length - 1].getBoundingClientRect();
    // Stay inside the glyphs. Chromium builds disagree on hits in the trailing whitespace.
    await userEvent.dragAndDrop(prose, prose, {
      steps: 15,
      sourcePosition: { x: first.left - box.left + 1, y: first.top - box.top + first.height / 2 },
      targetPosition: { x: last.right - box.left - 1, y: last.top - box.top + last.height / 2 },
    });
    expect(selection.toString()).toBe(expected);
    selection.selectAllChildren(prose);
    expect(selection.toString()).toBe(expected);
    expect(parent.querySelector(`.${srOnly}`)?.textContent).toBe(expected);
  } finally {
    selection.removeAllRanges();
    view.dispose();
    state.dispose();
    context.dispose();
    parent.remove();
  }
});
