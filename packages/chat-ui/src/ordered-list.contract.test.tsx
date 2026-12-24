/**
 * Browser contracts for ordered list numbers.
 *
 * These assertions need Chromium because they compare the rendered position of a
 * number with the text next to it.
 */

import { DEFAULT_THEME } from '@core/theme';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import { createChatState } from '@/state/chat-state';

const nextPaint = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function mountMessage(markdown: string): HTMLElement {
  const context = createChatContext({ theme: DEFAULT_THEME });
  const state = createChatState(context);
  state.transcript.history.seed([
    {
      id: 'turn-1',
      seq: 0,
      initiator: 'agent',
      items: [
        {
          kind: 'message',
          id: 'message-1',
          seq: 0,
          role: 'assistant',
          text: markdown,
        },
      ],
    },
  ]);

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:500px;';
  document.body.appendChild(host);
  const view = createChatView({ context, state, parent: host });

  cleanups.push(() => {
    view.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  });
  return host;
}

function elementWithText(host: HTMLElement, text: string): Element {
  const match = [...host.querySelectorAll('span[aria-hidden="true"], .pf, span, div')].find(
    (element) => element.childElementCount === 0 && element.textContent === text
  );
  if (!match) throw new Error(`"${text}" is not rendered`);
  return match;
}

describe('ordered list numbers', () => {
  it('shows each number in front of its item with the dots lined up', async () => {
    const host = mountMessage('9. Keep the cache\n10. Drop the cache\n\nOr:\n\n- Neither');
    await nextPaint();

    const nine = elementWithText(host, '9.').getBoundingClientRect();
    const ten = elementWithText(host, '10.').getBoundingClientRect();
    const text = elementWithText(host, 'Drop the cache').getBoundingClientRect();
    expect(nine.right).toBeCloseTo(ten.right, 0);
    expect(ten.right).toBeLessThan(text.left);
    expect(ten.left).toBeGreaterThanOrEqual(host.getBoundingClientRect().left);
    expect(ten.top).toBeLessThan(text.bottom);
    expect(ten.bottom).toBeGreaterThan(text.top);
    expect(elementWithText(host, '•')).toBeTruthy();
  });
});

describe('task list checkboxes', () => {
  it('shows the state of each task in front of its text', async () => {
    const host = mountMessage('- [x] Write the parser\n- [ ] Ship it\n- Plain item');
    await nextPaint();

    const checked = elementWithText(host, '☑').getBoundingClientRect();
    const unchecked = elementWithText(host, '☐').getBoundingClientRect();
    const done = elementWithText(host, 'Write the parser').getBoundingClientRect();
    const open = elementWithText(host, 'Ship it').getBoundingClientRect();
    expect(checked.right).toBeLessThan(done.left);
    expect(checked.left).toBeGreaterThanOrEqual(host.getBoundingClientRect().left);
    expect(checked.top).toBeLessThan(done.bottom);
    expect(checked.bottom).toBeGreaterThan(done.top);
    expect(unchecked.right).toBeLessThan(open.left);
    expect(unchecked.top).toBeGreaterThan(done.top);
    expect(elementWithText(host, '•')).toBeTruthy();
  });
});

describe('bullet lists', () => {
  it('draws one bullet for an item with two paragraphs', async () => {
    const host = mountMessage('- First item\n\n  More on the first item\n\n- Second item');
    await nextPaint();

    const bullets = [...host.querySelectorAll('span[aria-hidden="true"]')].filter(
      (element) => element.textContent === '•'
    );
    expect(bullets).toHaveLength(2);
    const first = elementWithText(host, 'First item').getBoundingClientRect();
    const more = elementWithText(host, 'More on the first item').getBoundingClientRect();
    expect(more.left).toBeCloseTo(first.left, 0);
  });
});
