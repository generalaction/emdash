import { DEFAULT_THEME } from '@core/theme';
import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import { createChatState } from '@/state/chat-state';

describe('chat timeline minimap', () => {
  it.each([1, 2, 12])('renders navigation marks only when %i prompts overflow', async (count) => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    state.transcript.history.seed(
      Array.from({ length: count }, (_, i) => ({
        id: `minimap-turn-${i}`,
        seq: i,
        initiator: 'user',
        items: [
          {
            kind: 'message',
            id: `minimap-prompt-${i}`,
            seq: 0,
            role: 'user',
            text: `Prompt ${i + 1}`,
          },
          {
            kind: 'message',
            id: `minimap-reply-${i}`,
            seq: 1,
            role: 'assistant',
            text: count === 1 ? 'A long reply. '.repeat(400) : `Reply ${i + 1}`,
          },
        ],
        outcome: { kind: 'done' },
      }))
    );
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:840px;height:340px;';
    document.body.append(host);
    const view = createChatView({ context, state, parent: host });
    const scroll = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
    try {
      await expect
        .poll(() => getComputedStyle(scroll).scrollbarWidth)
        .toBe(count === 1 ? 'auto' : 'none');
      await expect.poll(() => scroll.scrollHeight > scroll.clientHeight).toBe(count !== 2);
      const getMinimap = () => host.querySelector('[data-timeline-minimap]');
      await expect.poll(() => Boolean(getMinimap())).toBe(count > 2);
      const minimap = getMinimap();
      if (count <= 2) {
        expect(minimap).toBeNull();
        return;
      }

      expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
      expect(minimap).not.toBeNull();
      const marks = [...minimap!.querySelectorAll('[data-minimap-mark]')];
      expect(marks).toHaveLength(count);
      const centerX = (element: Element) => {
        const { left, width } = element.getBoundingClientRect();
        return left + width / 2;
      };
      for (const direction of ['previous', 'next']) {
        const chevron = minimap!.querySelector(`[data-direction="${direction}"] svg`)!;
        expect(centerX(chevron)).toBeCloseTo(centerX(marks[0]), 1);
      }
      const target = minimap!.querySelector<HTMLButtonElement>('[aria-label^="Jump to message"]')!;
      view.scrollToTop();
      await expect.poll(() => marks[0].getAttribute('data-in-view')).toBe('true');
      expect(marks.at(-1)?.getAttribute('data-in-view')).toBe('false');

      const box = target.getBoundingClientRect();
      target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: box.bottom - 1 }));
      expect(target.textContent).toContain('Prompt 12');
      expect(target.textContent).toContain('Reply 12');
      target.focus();
      await userEvent.keyboard('{End}');
      target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientY: box.top + 1 }));
      target.dispatchEvent(new MouseEvent('mouseleave'));
      await userEvent.keyboard('{Enter}');
      await expect.poll(() => marks.at(-1)?.getAttribute('data-in-view')).toBe('true');
      expect(marks[0].getAttribute('data-in-view')).toBe('false');

      await userEvent.keyboard('{Home}{Enter}');
      await expect.poll(() => scroll.scrollTop).toBeLessThan(12);
      const next = minimap!.querySelector<HTMLButtonElement>('[data-direction="next"]')!;
      await expect.poll(() => next.disabled).toBe(false);
      next.click();
      await expect.poll(() => scroll.scrollTop).toBeGreaterThan(30);

      await userEvent.keyboard('{Home}{Enter}');
      await expect.poll(() => scroll.scrollTop).toBeLessThan(12);
      const before = scroll.scrollTop;
      target.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 })
      );
      await expect.poll(() => scroll.scrollTop).toBeGreaterThan(before + 60);

      host.style.width = '280px';
      await expect.poll(() => minimap?.getAttribute('data-persistent')).toBe('false');
      await userEvent.keyboard('{Home}');
      const preview = target.querySelector('[aria-hidden="true"]:not([data-minimap-mark])');
      expect(preview?.getBoundingClientRect().right).toBeLessThanOrEqual(host.clientWidth);
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  });

  it('advances Next to a visible upcoming prompt instead of skipping it', async () => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    state.transcript.history.seed([
      {
        id: 't0',
        seq: 0,
        initiator: 'user',
        items: [
          { kind: 'message', id: 'p0', seq: 0, role: 'user', text: 'Prompt 1' },
          { kind: 'message', id: 'r0', seq: 1, role: 'assistant', text: 'Reply 1. '.repeat(40) },
        ],
        outcome: { kind: 'done' },
      },
      {
        id: 't1',
        seq: 1,
        initiator: 'user',
        items: [
          { kind: 'message', id: 'p1', seq: 0, role: 'user', text: 'Prompt 2' },
          { kind: 'message', id: 'r1', seq: 1, role: 'assistant', text: 'Reply 2. '.repeat(300) },
        ],
        outcome: { kind: 'done' },
      },
    ]);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:840px;height:360px;';
    document.body.append(host);
    const view = createChatView({ context, state, parent: host });
    const scroll = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
    try {
      view.scrollToTop();
      const minimap = await expect
        .poll(() => host.querySelector('[data-timeline-minimap]'))
        .toBeTruthy()
        .then(() => host.querySelector('[data-timeline-minimap]')!);
      const next = minimap.querySelector<HTMLButtonElement>('[data-direction="next"]')!;
      // Scroll slightly into Reply 1 so Prompt 2 is visible lower in the viewport but not at the inset.
      scroll.scrollTop = 90;
      scroll.dispatchEvent(new Event('scroll'));
      await expect
        .poll(() => {
          const p2 = host.querySelector<HTMLElement>('[data-user-card="p1"]');
          if (!p2) return false;
          const rect = p2.getBoundingClientRect();
          const sRect = scroll.getBoundingClientRect();
          return rect.top > sRect.top + 40 && rect.top < sRect.bottom;
        })
        .toBe(true);
      await expect.poll(() => next.disabled).toBe(false);
      next.click();
      await expect
        .poll(() => {
          const row = host
            .querySelector<HTMLElement>('[data-user-card="p1"]')
            ?.closest<HTMLElement>('[data-index]');
          if (!row) return Number.POSITIVE_INFINITY;
          return Math.abs(
            row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 24
          );
        })
        .toBeLessThan(2);
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  });
});
