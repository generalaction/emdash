/**
 * Browser contract tests for createChatView / ChatView.setModel.
 *
 * These run in Chromium via @vitest/browser-playwright so they have real DOM
 * layout and Solid's reactive scheduler. They guard against regressions in the
 * Monaco-style model-swap introduced in the ChatView setModel refactor.
 */

import { DEFAULT_THEME } from '@core/theme';
import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import { generateMockTranscript } from '@/mock-transcript';
import type { ChatPlanEntry, TranscriptTurn } from '@/model';
import { createChatState, pinTopMode } from '@/state/chat-state';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Resolve after two rAF ticks so Solid has committed a reactive update. */
const nextPaint = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

async function waitFor<T>(fn: () => T | null, frames = 10): Promise<T | null> {
  for (let i = 0; i < frames; i++) {
    const value = fn();
    if (value) return value;
    await nextPaint();
  }
  return null;
}

async function mountPlan(entries: ChatPlanEntry[]) {
  const ctx = createChatContext({ theme: DEFAULT_THEME });
  const state = createChatState(ctx);
  const plan = { kind: 'plan' as const, id: 'plan-fade-contract', entries };
  state.transcript.history.seed([
    {
      id: 'plan-turn',
      seq: 0,
      initiator: 'agent',
      // ChatPlan is a renderer-owned compatibility item accepted by the transcript flattener.
      items: [plan] as unknown as TranscriptTurn['items'],
    },
  ]);

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:300px;';
  document.body.appendChild(host);
  const view = createChatView({ context: ctx, state, parent: host });
  await nextPaint();

  return {
    host,
    dispose: () => {
      view.dispose();
      ctx.dispose();
      state.dispose();
      document.body.removeChild(host);
    },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('createChatView', () => {
  it('mounts without error', async () => {
    const ctx = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(ctx);
    state.transcript.history.seed(generateMockTranscript(10, 1));

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:600px;';
    document.body.appendChild(host);

    let view: ReturnType<typeof createChatView> | null = null;
    expect(() => {
      view = createChatView({ context: ctx, state, parent: host });
    }).not.toThrow();

    await nextPaint();
    view!.dispose();
    ctx.dispose();
    state.dispose();
    document.body.removeChild(host);
  });

  it('scrolls to top and bottom through the view handle', async () => {
    const ctx = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(ctx);
    state.transcript.history.seed(generateMockTranscript(80, 10));

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:300px;';
    document.body.appendChild(host);

    const view = createChatView({ context: ctx, state, parent: host });
    await nextPaint();

    const scrollEl = host.querySelector('[data-chat-scroll]') as HTMLElement | null;
    expect(scrollEl).not.toBeNull();

    view.scrollToBottom();
    await nextPaint();
    expect(scrollEl!.scrollTop).toBeGreaterThan(0);

    view.scrollToTop();
    await nextPaint();
    expect(scrollEl!.scrollTop).toBe(0);

    view.dispose();
    ctx.dispose();
    state.dispose();
    document.body.removeChild(host);
  });

  it('aligns pinned user messages with the measured transcript column', async () => {
    const ctx = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(ctx);
    state.transcript.history.seed(generateMockTranscript(80, 11));

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:320px;';
    document.body.appendChild(host);

    const view = createChatView({ context: ctx, state, parent: host, pinUserMessages: true });
    await nextPaint();

    view.scrollToBottom();
    const pinnedCard = await waitFor(
      () => host.querySelector('[aria-hidden="true"] [data-user-card]') as HTMLElement | null
    );

    expect(pinnedCard).not.toBeNull();

    const probe = host.querySelector('[data-chat-width-probe]') as HTMLElement | null;
    expect(probe).not.toBeNull();

    const pinRect = pinnedCard!.getBoundingClientRect();
    const probeRect = probe!.getBoundingClientRect();
    expect(Math.abs(pinRect.left - probeRect.left)).toBeLessThan(1);
    expect(Math.abs(pinRect.width - probeRect.width)).toBeLessThan(1);

    view.dispose();
    ctx.dispose();
    state.dispose();
    document.body.removeChild(host);
  });

  it.each([0, 8])(
    'keeps a short outgoing turn pinned while history is delayed with %i previous turns',
    async (historySize) => {
      const ctx = createChatContext({ theme: DEFAULT_THEME });
      const state = createChatState(ctx);
      const previous = generateMockTranscript(historySize, 12);
      const active: TranscriptTurn = {
        id: 'outgoing-turn',
        seq: 100,
        initiator: 'user',
        items: [
          { kind: 'message', id: 'outgoing-user', seq: 0, role: 'user', text: 'Say hello' },
          { kind: 'message', id: 'outgoing-reply', seq: 1, role: 'assistant', text: 'Hello!' },
        ],
      };
      const position = {
        generation: 'pinned-handoff',
        historyRevision: 0,
        lastCommittedTurnSeq: previous.at(-1)?.seq ?? null,
      };
      state.transcript.applyPage({
        kind: 'available',
        turns: previous,
        nextCursor: null,
        position,
        coverage: { fromSeq: null, beforeSeq: null },
      });
      state.transcript.observe({ ...position, activeTurn: active });

      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:600px;';
      document.body.appendChild(host);
      const view = createChatView({ context: ctx, state, parent: host, pinUserMessages: true });

      try {
        await nextPaint();
        view.scrollToBottom();
        const userCard = await waitFor(() =>
          host.querySelector<HTMLElement>('[data-chat-canvas] [data-user-card="outgoing-user"]')
        );
        expect(userCard).not.toBeNull();
        await nextPaint();
        const scroll = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
        const pinnedTop = userCard!.getBoundingClientRect().top;
        const pinnedScroll = scroll.scrollTop;
        expect(pinnedTop - scroll.getBoundingClientRect().top).toBeLessThan(100);

        const committedPosition = { ...position, historyRevision: 1, lastCommittedTurnSeq: 100 };
        state.transcript.observe({ ...committedPosition, activeTurn: null });
        await nextPaint();
        await nextPaint();

        expect(state.transcript.state.committedTurns).toHaveLength(historySize);
        expect(Math.abs(scroll.scrollTop - pinnedScroll)).toBeLessThan(1);
        const retainedCard = host.querySelector<HTMLElement>(
          '[data-chat-canvas] [data-user-card="outgoing-user"]'
        );
        expect(retainedCard).not.toBeNull();
        expect(Math.abs(retainedCard!.getBoundingClientRect().top - pinnedTop)).toBeLessThan(1);

        state.transcript.applyPage({
          kind: 'available',
          turns: [...previous, { ...active, outcome: { kind: 'done', reason: 'end_turn' } }],
          nextCursor: null,
          position: committedPosition,
          coverage: { fromSeq: null, beforeSeq: null },
        });
        await nextPaint();
        expect(Math.abs(scroll.scrollTop - pinnedScroll)).toBeLessThan(1);
      } finally {
        view.dispose();
        ctx.dispose();
        state.dispose();
        host.remove();
      }
    }
  );
});

describe('plan preview fade', () => {
  it('only shows the bottom fade when rendered entries overflow the preview', async () => {
    const fitting = await mountPlan([
      { content: 'Review the repository', status: 'completed', priority: 'high' },
      { content: 'Summarize the architecture', status: 'in_progress', priority: 'medium' },
      { content: 'Document requirements', status: 'pending', priority: 'medium' },
    ]);

    try {
      const scroll = fitting.host.querySelector('[data-preview-scroll]');
      expect(scroll).not.toBeNull();
      expect(scroll!.scrollHeight).toBeLessThanOrEqual(scroll!.clientHeight);
      expect(fitting.host.querySelector('[data-preview-overlay="fade-bottom"]')).toBeNull();
    } finally {
      fitting.dispose();
    }

    const overflowing = await mountPlan(
      Array.from({ length: 5 }, () => ({
        content: '',
        status: 'pending' as const,
        priority: 'medium' as const,
      }))
    );

    try {
      const scroll = overflowing.host.querySelector('[data-preview-scroll]');
      expect(scroll).not.toBeNull();
      expect(scroll!.scrollHeight).toBeGreaterThan(scroll!.clientHeight);
      expect(overflowing.host.querySelector('[data-preview-overlay="fade-bottom"]')).not.toBeNull();
    } finally {
      overflowing.dispose();
    }
  });
});

describe('scroll range at the fit boundary', () => {
  const paragraphs = (n: number, text = 'One line.') => Array(n).fill(text).join('\n\n');
  const turn = (seq: number, reply: string): TranscriptTurn => ({
    id: `turn-${seq}`,
    seq,
    initiator: 'user',
    items: [
      { kind: 'message', id: `user-${seq}`, seq: 0, role: 'user', text: 'Hello' },
      { kind: 'message', id: `reply-${seq}`, seq: 1, role: 'assistant', text: reply },
    ],
  });

  async function mount(replies: string[], zoom = 1, slot = true) {
    const ctx = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(ctx);
    state.transcript.history.seed(
      replies.map((reply, i) => ({ ...turn(i, reply), outcome: { kind: 'done' } }))
    );
    const host = document.createElement('div');
    host.style.cssText = `position:fixed;top:0;left:0;width:800px;height:720px;zoom:${zoom}`;
    document.body.appendChild(host);
    const view = createChatView({
      context: ctx,
      state,
      parent: host,
      composer: slot ? 'slot' : 'none',
      pinUserMessages: true,
    });
    const composer = document.createElement('div');
    composer.style.height = '82px';
    view.composerSlot?.appendChild(composer);
    const scroll = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
    const canvas = host.querySelector<HTMLElement>('[data-chat-canvas]')!;
    await nextPaint();
    await nextPaint();
    return {
      ctx,
      state,
      host,
      composer,
      view,
      scroll,
      canvas,
      dispose() {
        view.dispose();
        state.dispose();
        ctx.dispose();
        host.remove();
      },
    };
  }

  // Sample every displayed frame, including intermediate virtual-height corrections.
  async function movement(el: HTMLElement, change: () => void, frames = 6) {
    const positions = [el.scrollTop];
    change();
    for (let i = 0; i < frames; i++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      positions.push(el.scrollTop);
    }
    return Math.max(...positions.slice(1).map((v, i) => Math.abs(v - positions[i]!)));
  }

  function acknowledgedTurn(): TranscriptTurn {
    const active = turn(10, 'Hi!');
    return {
      ...active,
      items: active.items.map((item) =>
        item.kind === 'message' && item.role === 'user' ? { ...item, promptId: 'outgoing' } : item
      ),
    };
  }

  async function finishPinnedTurn(f: Awaited<ReturnType<typeof mount>>) {
    f.host.style.height = '500px';
    await nextPaint();
    f.state.session.setPendingPrompt({ id: 'outgoing', text: 'Hello' });
    f.view.setScrollMode(pinTopMode('outgoing'));
    await nextPaint();
    f.state.transcript.activeTurn.set(acknowledgedTurn());
    await nextPaint();
    f.state.transcript.activeTurn.commit();
    await nextPaint();
    await nextPaint();
    expect(f.state.session.state.pendingPrompt).toBeNull();
    expect(f.state.transcript.state.activeTurnSnapshot).toBeNull();
    expect(f.scroll.scrollTop).toBeGreaterThan(f.scroll.clientHeight);
    expect(
      Math.abs(f.scroll.scrollHeight - f.scroll.clientHeight - f.scroll.scrollTop)
    ).toBeLessThan(1);
  }

  type Fixture = Awaited<ReturnType<typeof mount>>;
  const promptInset = (f: Fixture, id = 'user-10') =>
    f.canvas.querySelector(`[data-user-card="${id}"]`)!.getBoundingClientRect().top -
    f.scroll.getBoundingClientRect().top;

  async function park(f: Fixture, up: number) {
    f.scroll.scrollTop -= up;
    // Let the real gesture settle before changing the layout underneath it.
    for (let i = 0; i < 10; i++) await nextPaint();
    expect(promptInset(f)).toBe(8 + up);
  }

  function page(f: Fixture, generation: string, turns: readonly TranscriptTurn[]) {
    expect(
      f.state.transcript.applyPage({
        kind: 'available',
        turns: [...turns],
        position: { generation, historyRevision: 1, lastCommittedTurnSeq: turns.at(-1)!.seq },
        nextCursor: null,
        coverage: { fromSeq: null, beforeSeq: null },
      })
    ).toBe(true);
  }

  it.each([1, 47, 49, 300])('returns twice after scrolling up %i px as on main', async (up) => {
    const f = await mount(Array<string>(10).fill('Hi!'));
    const other = createChatState(f.ctx);
    try {
      await finishPinnedTurn(f);
      await park(f, up);
      // main: 9→8→8, 55→8→8, 57→57→57, 308→308→308.
      const insets = [];
      for (let n = 0; n < 2; n++) {
        f.view.setModel(other);
        await nextPaint();
        f.view.setModel(f.state);
        await nextPaint();
        insets.push(promptInset(f));
      }
      const expected = up <= 48 ? 8 : 8 + up;
      expect(insets).toEqual([expected, expected]);
    } finally {
      f.dispose();
      other.dispose();
    }
  });

  it.each(['append', 'regenerate'])(
    'follows the finished tail after %s while away',
    async (change) => {
      const f = await mount(Array<string>(10).fill('Hi!'));
      const other = createChatState(f.ctx);
      try {
        await finishPinnedTurn(f);
        await park(f, 1);
        f.view.setModel(other);
        await nextPaint();
        const history = f.state.transcript.state.committedTurns;
        page(
          f,
          'updated',
          change === 'append'
            ? [...history, { ...turn(11, 'Another reply'), outcome: { kind: 'done' } }]
            : [...history.slice(0, -1), { ...turn(10, paragraphs(20)), outcome: { kind: 'done' } }]
        );
        f.view.setModel(f.state);
        await nextPaint();
        await nextPaint();
        // main: no gap below the viewport; same-turn regeneration ends at 1386, not 1163.
        expect(f.scroll.scrollTop).toBe(change === 'append' ? 1278 : 1386);
        expect(f.scroll.scrollHeight - f.scroll.clientHeight - f.scroll.scrollTop).toBe(0);
      } finally {
        f.dispose();
        other.dispose();
      }
    }
  );

  it.each(['narrow', 'prepend', 'rebuilt IDs', 'reset and reload'])(
    'keeps the visible finished prompt at main’s inset through %s',
    async (change) => {
      const text =
        change === 'narrow'
          ? 'These words fit across a wide transcript but wrap onto more lines in a narrow pane.'
          : 'Hi!';
      const f = await mount(Array<string>(10).fill(text));
      try {
        page(f, 'original', f.state.transcript.state.committedTurns);
        await finishPinnedTurn(f);
        await park(f, 1);
        const height = f.scroll.scrollHeight;
        const before = promptInset(f);
        let id = 'user-10';
        if (change === 'narrow') f.host.style.width = '340px';
        else if (change === 'prepend') {
          f.state.transcript.history.prepend(
            Array.from({ length: 5 }, (_, i) => turn(i - 5, 'Hi!'))
          );
        } else {
          const history = f.state.transcript.state.committedTurns.map((t) => turn(t.seq, 'Hi!'));
          if (change === 'reset and reload') {
            f.state.transcript.reset();
            await nextPaint();
            expect(f.canvas.querySelector('[data-user-card]')).toBeNull();
            page(f, 'reload', history);
          } else {
            id = 'new-user-10';
            page(
              f,
              'replay',
              history.map((t) => ({
                ...t,
                id: `new-${t.id}`,
                items: t.items.map((item) => ({ ...item, id: `new-${item.id}` })),
              }))
            );
          }
        }
        // Compare visible prompt movement, not scrollTop: prepending 570px of
        // history must change scrollTop to keep the prompt stationary.
        let peak = 0;
        for (let frame = 0; frame < 12; frame++) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          if (f.canvas.querySelector(`[data-user-card="${id}"]`)) {
            peak = Math.max(peak, Math.abs(promptInset(f, id) - before));
          }
        }
        const after = promptInset(f, id);
        // main: 9 → 8 px, including the first frame with the reloaded row.
        expect(peak).toBeLessThanOrEqual(1);
        expect(after).toBe(8);
        await nextPaint();
        expect(promptInset(f, id)).toBe(8);
        if (change === 'narrow' || change === 'prepend')
          expect(f.scroll.scrollHeight).toBeGreaterThan(height);
      } finally {
        f.dispose();
      }
    }
  );

  it('keeps the pending prompt pinned on direct history acknowledgment in tail mode', async () => {
    const f = await mount(Array<string>(10).fill('Hi!'));
    try {
      f.host.style.height = '500px';
      await nextPaint();
      f.state.session.setPendingPrompt({ id: 'outgoing', text: 'Hello' });
      f.view.setScrollMode(pinTopMode('outgoing'));
      await nextPaint();
      await nextPaint();
      f.scroll.scrollTop -= 1;
      await nextPaint();
      expect(f.state.scroll.get().kind).toBe('tail');
      // Return the last pixel so normal tail-following contributes no movement.
      f.scroll.scrollTop = f.scroll.scrollHeight;
      await nextPaint();
      const inset = (id: string) =>
        f.canvas.querySelector(`[data-user-card="${id}"]`)!.getBoundingClientRect().top -
        f.scroll.getBoundingClientRect().top;
      expect(inset('outgoing')).toBe(8);
      const peak = await movement(
        f.scroll,
        () =>
          f.state.transcript.applyPage({
            kind: 'available',
            turns: [
              ...f.state.transcript.state.committedTurns,
              {
                ...acknowledgedTurn(),
                outcome: { kind: 'done' },
              },
            ],
            position: { generation: 'direct', historyRevision: 1, lastCommittedTurnSeq: 10 },
            nextCursor: null,
            coverage: { fromSeq: null, beforeSeq: null },
          }),
        20
      );
      expect(f.state.session.state.pendingPrompt).toBeNull();
      // main moves 114 px (122→8); including the optimistic row removes that motion.
      expect(inset('user-10')).toBe(8);
      expect(peak).toBe(0);
    } finally {
      f.dispose();
    }
  });

  it.each([1, 1.25])(
    'scrolls a finished pin by exactly the input, as on main, at %sx zoom',
    async (zoom) => {
      const f = await mount(Array<string>(10).fill('Hi!'), zoom);
      try {
        await finishPinnedTurn(f);
        const { scroll, view } = f;
        const bottom = scroll.scrollTop;
        const height = scroll.scrollHeight;
        const checkScroll = async (target: number, move: () => void) => {
          move();
          const applied = scroll.scrollTop; // Chromium quantizes to device pixels.
          expect(Math.abs(target - applied)).toBeLessThanOrEqual(0.5 / zoom + 0.001);
          for (let frame = 0; frame < 3; frame++) {
            await nextPaint();
            expect(scroll.scrollTop).toBe(applied);
            expect(scroll.scrollHeight).toBe(height);
          }
        };
        // main: bottom=1164, height=1664; no unrequested movement on any nudge or return.
        expect(bottom).toBe(1164);
        expect(height).toBe(1664);
        await checkScroll(bottom, () => view.scrollToBottom());
        view.setScrollMode(pinTopMode('outgoing'));
        for (const delta of [1, 47, 49]) {
          await checkScroll(bottom - delta, () => {
            scroll.scrollTop = bottom - delta;
          });
          expect(f.state.scroll.get().kind).toBe(delta <= 48 ? 'tail' : 'anchor');
          await checkScroll(bottom, () => {
            scroll.scrollTop = bottom;
          });
          // Exercise both the optimistic-id fallback and a resolved row anchor.
          view.setScrollMode(pinTopMode('user-10'));
        }
        await checkScroll(bottom - 49, () => {
          scroll.scrollTop = bottom - 49;
        });
        await checkScroll(bottom, () => view.scrollToBottom());
        f.state.session.setPendingPrompt({ id: 'next', text: 'Another question' });
        view.setScrollMode(pinTopMode('next'));
        await nextPaint();
        const next = f.canvas.querySelector<HTMLElement>('[data-user-card="next"]')!;
        expect(
          Math.abs(
            (next.getBoundingClientRect().top - scroll.getBoundingClientRect().top) / zoom - 8
          )
        ).toBeLessThan(1);
        expect(scroll.scrollTop).toBeGreaterThan(bottom);
      } finally {
        f.dispose();
      }
    }
  );

  it('keeps a finished pin through wheel, keyboard and viewport changes', async () => {
    const f = await mount(Array<string>(10).fill('Hi!'));
    try {
      await finishPinnedTurn(f);
      const { scroll } = f;
      const bottom = scroll.scrollTop;
      const height = scroll.scrollHeight;
      await userEvent.wheel(scroll, { delta: { y: -47 } });
      await expect.poll(() => scroll.scrollTop).toBe(bottom - 47);
      expect(scroll.scrollHeight).toBe(height);

      scroll.tabIndex = 0;
      scroll.focus({ preventScroll: true });
      await userEvent.keyboard('{PageUp}');
      await expect.poll(() => scroll.scrollTop).toBeLessThan(bottom - 100);
      expect(f.state.scroll.get().kind).toBe('anchor');
      await userEvent.keyboard('{End}');
      await expect.poll(() => scroll.scrollTop).toBe(bottom);
      await nextPaint();
      expect(scroll.scrollHeight).toBe(height);
      expect(f.state.scroll.get().kind).toBe('tail');

      f.view.setScrollMode(pinTopMode('user-10'));
      f.composer.style.height = '120px';
      await nextPaint();
      await nextPaint();
      expect(scroll.scrollTop).toBe(bottom);
      expect(scroll.scrollHeight).toBe(height);
      expect(f.state.scroll.get().kind).toBe('anchor');
      f.host.style.height = '520px';
      for (let i = 0; i < 10; i++) await nextPaint();
      const enlarged = scroll.scrollTop;
      f.host.style.height = '600px';
      for (let i = 0; i < 10; i++) await nextPaint();
      expect(scroll.scrollHeight).toBe(height + 100);
      // main settles 20 then another 60 px above the initial pin. A resize is
      // not a scroll gesture: projection can keep the card at its original inset.
      expect(enlarged).toBe(bottom);
      expect(scroll.scrollTop).toBe(bottom);
    } finally {
      f.dispose();
    }
  });

  it.each([1, 1.25, 1.5])('follows fractional overflow at %sx zoom', async (zoom) => {
    const f = await mount([paragraphs(6), 'Hi!'], zoom);
    try {
      const natural = parseFloat(f.canvas.style.height);
      expect(natural).toBe(496);
      f.host.style.height = `${natural + 1}px`;
      await nextPaint();
      let peak = 0;
      for (const delta of [1, 0.3, -0.4, -1, 0, 1]) {
        peak = Math.max(
          peak,
          await movement(f.scroll, () => {
            f.host.style.height = `${natural + delta}px`;
          })
        );
      }
      expect(peak).toBeLessThanOrEqual(1);
      expect(f.scroll.scrollTop).toBe(0);
    } finally {
      f.dispose();
    }
  });

  it('moves a fitting pinned turn by at most the height of each streamed paragraph', async () => {
    const f = await mount([paragraphs(5)]);
    try {
      f.host.style.height = '500px';
      f.state.transcript.activeTurn.set(turn(1, paragraphs(1)));
      f.view.setScrollMode(pinTopMode('user-1'));
      await nextPaint();
      await nextPaint();
      const start = f.scroll.scrollTop;
      let peak = 0;
      for (let n = 2; n <= 10; n++) {
        peak = Math.max(
          peak,
          await movement(f.scroll, () => f.state.transcript.activeTurn.set(turn(1, paragraphs(n))))
        );
      }
      expect(f.scroll.scrollTop).toBeGreaterThan(0);
      expect(start).toBe(0);
      expect(peak).toBeLessThanOrEqual(26);
    } finally {
      f.dispose();
    }
  });

  it.each([2, 8])(
    'restores the full pin range as the composer grows and shrinks (%i turns)',
    async (n) => {
      const f = await mount([paragraphs(6), ...Array<string>(n - 1).fill('Hi!')]);
      try {
        f.host.style.height = '550px';
        f.composer.style.height = '80px';
        await nextPaint();
        await nextPaint();
        f.view.scrollToBottom();
        const initial = f.scroll.scrollTop;
        const grow = await movement(f.scroll, () => {
          f.composer.style.height = '260px';
        });
        const grown = f.scroll.scrollTop;
        const gap =
          f.composer.getBoundingClientRect().top -
          f.canvas.lastElementChild!.getBoundingClientRect().bottom;
        const shrink = await movement(f.scroll, () => {
          f.composer.style.height = '80px';
        });
        // main: the full pin is 268 / 952. Only the two-turn chat fits at 80px.
        expect(initial).toBe(n === 2 ? 0 : 952);
        expect(grown).toBe(n === 2 ? 268 : 952);
        expect(gap).toBe(168);
        expect(f.scroll.scrollTop).toBe(initial);
        expect(Math.max(grow, shrink)).toBe(Math.abs(grown - initial));
      } finally {
        f.dispose();
      }
    }
  );

  it.each(['reply', 'history'])(
    'reflows %s on a narrow resize and fits again on widening',
    async (wrap) => {
      const text = paragraphs(
        6,
        'These words fit across a wide transcript but wrap onto more lines in a narrow pane.'
      );
      const f = await mount(wrap === 'history' ? [text, 'Hi!'] : ['Hi!', text]);
      try {
        f.host.style.height = '550px';
        await nextPaint();
        f.view.scrollToBottom();
        for (let i = 0; i < 10; i++) await nextPaint();
        const wide = f.scroll.scrollTop;
        const peak = await movement(f.scroll, () => {
          f.host.style.width = '320px';
        });
        const narrow = f.scroll.scrollTop;
        const gap =
          f.composer.getBoundingClientRect().top -
          f.canvas.lastElementChild!.getBoundingClientRect().bottom;
        await movement(f.scroll, () => {
          f.host.style.width = '800px';
        });
        expect(wide).toBe(0);
        expect(peak).toBeLessThanOrEqual(narrow);
        // Rewrapping the reply uses natural overflow. Rewrapping the earlier turn
        // puts the last prompt fully behind the composer, granting main's full pin.
        expect(narrow).toBe(wrap === 'reply' ? 186 : 508);
        expect(gap).toBe(wrap === 'reply' ? 24 : 346);
        expect(f.scroll.scrollTop).toBe(0);
      } finally {
        f.dispose();
      }
    }
  );

  it('projects a pending prompt when external bottom padding changes', async () => {
    const f = await mount([paragraphs(6)], 1, false);
    try {
      f.view.setContentPadding({ bottom: 40 });
      f.state.session.setPendingPrompt({ id: 'pending', text: 'Hello' });
      f.view.setScrollMode(pinTopMode('pending'));
      await nextPaint();
      const card = f.canvas.querySelector<HTMLElement>('[data-user-card="pending"]')!;
      const inset = () => card.getBoundingClientRect().top - f.scroll.getBoundingClientRect().top;
      expect(f.scroll.scrollTop).toBe(0);
      expect(inset()).toBe(276);
      let scrolls = 0;
      f.scroll.addEventListener('scroll', () => scrolls++);
      await movement(f.scroll, () => f.view.setContentPadding({ bottom: 440 }));
      expect(inset()).toBe(8);
      expect(scrolls).toBe(1);
      await movement(f.scroll, () => f.view.setContentPadding({ top: 12, bottom: 440 }));
      expect(inset()).toBe(8);
      expect(scrolls).toBe(2);
      // When the prompt is only partly covered, the pin has an intermediate
      // position too. It must not switch from unpinned to fully pinned in one pixel.
      const full = f.scroll.scrollTop;
      await movement(f.scroll, () => f.view.setContentPadding({ bottom: 405, top: 0 }));
      const partial = f.scroll.scrollTop;
      const step = await movement(f.scroll, () => f.view.setContentPadding({ bottom: 406 }));
      expect(partial).toBeGreaterThan(0);
      expect(partial).toBeLessThan(full);
      expect(step).toBeLessThanOrEqual(4);
    } finally {
      f.dispose();
    }
  });
});

describe('pinned prompts in overflowing chats', () => {
  it.each(['reopen', 'history acknowledgment', 'resize', 'composer growth'] as const)(
    'preserves the prompt position after %s',
    async (handoff) => {
      const ctx = createChatContext({ theme: DEFAULT_THEME });
      const state = createChatState(ctx, { uri: 'pinned-chat' });
      const other = createChatState(ctx, { uri: 'other-chat' });
      const previous: TranscriptTurn = {
        id: 'previous-turn',
        seq: 0,
        initiator: 'user',
        items: [
          { kind: 'message', id: 'previous-prompt', seq: 0, role: 'user', text: 'Write a list' },
          {
            kind: 'message',
            id: 'previous-answer',
            seq: 1,
            role: 'assistant',
            text: Array.from({ length: 10 }, (_, index) => `Line ${index + 1}`).join('\n\n'),
          },
        ],
        outcome: { kind: 'done' },
      };
      const turn: TranscriptTurn = {
        id: 'short-turn',
        seq: 1,
        initiator: 'user',
        items: [
          {
            kind: 'message',
            id: 'actual-prompt',
            promptId: 'optimistic-prompt',
            seq: 0,
            role: 'user',
            text: 'Hello',
          },
          { kind: 'message', id: 'reply', seq: 1, role: 'assistant', text: 'Hi!' },
        ],
      };
      const position = {
        generation: 'pinning',
        historyRevision: 0,
        lastCommittedTurnSeq: 0,
      };
      state.transcript.applyPage({
        kind: 'available',
        turns: [previous],
        nextCursor: null,
        position,
        coverage: { fromSeq: null, beforeSeq: null },
      });

      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:280px;';
      const startsFitting = handoff === 'resize' || handoff === 'composer growth';
      if (startsFitting) host.style.height = '720px';
      document.body.appendChild(host);
      const composer = document.createElement('div');
      composer.style.height = '40px';
      const view = createChatView({
        context: ctx,
        state,
        parent: host,
        pinUserMessages: true,
        composer: handoff === 'composer growth' ? 'slot' : undefined,
      });
      view.composerSlot?.appendChild(composer);
      const scroll = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
      const inset = (id: string) => {
        const card = host.querySelector<HTMLElement>(`[data-chat-canvas] [data-user-card="${id}"]`);
        return card
          ? Math.round(card.getBoundingClientRect().top - scroll.getBoundingClientRect().top)
          : null;
      };

      try {
        await expect.poll(() => scroll.clientHeight).toBe(startsFitting ? 720 : 280);
        state.session.setPendingPrompt({ id: 'optimistic-prompt', text: 'Hello', attachments: [] });
        view.setScrollMode(pinTopMode('optimistic-prompt'));

        if (startsFitting) {
          await expect.poll(() => inset('optimistic-prompt')).toBeGreaterThan(32);
          expect(scroll.scrollHeight).toBe(scroll.clientHeight);
          if (handoff === 'composer growth') composer.style.height = '440px';
          else host.style.height = '280px';
          await expect.poll(() => inset('optimistic-prompt')).toBe(8);
        } else {
          await expect.poll(() => inset('optimistic-prompt')).toBe(8);
          if (handoff === 'reopen') {
            state.transcript.activeTurn.set(turn);
            await expect.poll(() => inset('actual-prompt')).toBe(8);
          }
          const completed = { ...turn, outcome: { kind: 'done' as const } };
          state.transcript.applyPage({
            kind: 'available',
            turns: [previous, completed],
            nextCursor: null,
            position: { ...position, historyRevision: 1, lastCommittedTurnSeq: 1 },
            coverage: { fromSeq: null, beforeSeq: null },
          });
          await expect.poll(() => inset('actual-prompt')).toBe(8);
          if (handoff === 'reopen') {
            view.setModel(other);
            await nextPaint();
            view.setModel(state);
            await expect.poll(() => inset('actual-prompt')).toBe(8);
          }
        }
      } finally {
        view.dispose();
        state.dispose();
        other.dispose();
        ctx.dispose();
        host.remove();
      }
    }
  );

  it('pins the optimistic user card when its top scrolls out of view', async () => {
    const ctx = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(ctx);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:280px;';
    document.body.appendChild(host);
    const view = createChatView({ context: ctx, state, parent: host, pinUserMessages: true });
    const scroll = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
    const pending = {
      id: 'long-pending-prompt',
      text: Array.from({ length: 25 }, (_, i) => `Paragraph ${i + 1} of the pending prompt.`).join(
        '\n\n'
      ),
    };

    try {
      state.session.setPendingPrompt(pending);
      state.expandedUserId.set(pending.id);
      await expect.poll(() => scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight + 64);
      view.scrollToBottom();
      await expect
        .poll(
          () =>
            host.querySelector('[aria-hidden="true"] [data-user-card="long-pending-prompt"]')
              ?.textContent
        )
        .toContain('Paragraph 1 of the pending prompt.');
    } finally {
      view.dispose();
      state.dispose();
      ctx.dispose();
      host.remove();
    }
  });
});

describe('ChatView.setModel', () => {
  it.each(['saved history', 'a previously live turn'])(
    'opens a short completed chat at its normal inset after %s',
    async (source) => {
      const ctx = createChatContext({ theme: DEFAULT_THEME });
      const other = createChatState(ctx, { uri: 'other-chat' });
      const short = createChatState(ctx, { uri: 'short-chat' });
      const turn: TranscriptTurn = {
        id: 'short-turn',
        seq: 0,
        initiator: 'user',
        items: [
          {
            kind: 'message',
            id: 'short-user',
            seq: 0,
            role: 'user',
            text: 'Hi',
            promptId: 'pending-user',
          },
          {
            kind: 'message',
            id: 'short-reply',
            seq: 1,
            role: 'assistant',
            text: 'Hi! What can I help with?',
          },
        ],
      };
      other.transcript.history.seed(generateMockTranscript(12, 2));
      if (source === 'saved history') {
        short.transcript.history.seed([{ ...turn, outcome: { kind: 'done' } }]);
      }

      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:720px;';
      document.body.appendChild(host);
      const view = createChatView({
        context: ctx,
        state: other,
        parent: host,
        composer: 'slot',
        stickToBottom: true,
        pinUserMessages: true,
      });

      try {
        const composer = document.createElement('div');
        composer.style.height = '82px';
        view.composerSlot!.appendChild(composer);
        const scroll = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
        const promptCard = (id: string) =>
          host.querySelector<HTMLElement>(`[data-chat-canvas] [data-user-card="${id}"]`);
        const shortLayout = (id = 'short-user') => {
          const prompt = promptCard(id);
          if (!prompt) return null;
          return {
            inset: prompt.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
            scrollTop: scroll.scrollTop,
            overflow: scroll.scrollHeight - scroll.clientHeight,
          };
        };
        const fittedLayout = { inset: 32, scrollTop: 0, overflow: 0 };

        view.setModel(short);
        if (source === 'saved history') {
          await expect.poll(shortLayout).toEqual(fittedLayout);
        } else {
          short.session.setPendingPrompt({ id: 'pending-user', text: 'Hi', attachments: [] });
          view.setScrollMode(pinTopMode('pending-user'));
          await expect.poll(() => shortLayout('pending-user')).toEqual(fittedLayout);

          short.transcript.activeTurn.set(turn);
          await expect.poll(shortLayout).toEqual(fittedLayout);
          short.transcript.activeTurn.commit();
          await expect.poll(shortLayout).toEqual(fittedLayout);
        }

        view.setModel(other);
        await expect.poll(() => scroll.scrollTop).toBeGreaterThan(32);
        expect(promptCard('short-user')).toBeNull();
        view.setModel(short);
        await expect.poll(shortLayout).toEqual(fittedLayout);
      } finally {
        view.dispose();
        short.dispose();
        other.dispose();
        ctx.dispose();
        host.remove();
      }
    }
  );

  it('swaps models without throwing', async () => {
    const ctx = createChatContext({ theme: DEFAULT_THEME });
    const stateA = createChatState(ctx, { uri: 'conv-a' });
    const stateB = createChatState(ctx, { uri: 'conv-b' });
    stateA.transcript.history.seed(generateMockTranscript(12, 2));
    stateB.transcript.history.seed(generateMockTranscript(12, 3));

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:600px;';
    document.body.appendChild(host);

    const view = createChatView({ context: ctx, state: stateA, parent: host });
    await nextPaint();

    expect(() => view.setModel(stateB)).not.toThrow();
    await nextPaint();

    expect(() => view.setModel(stateA)).not.toThrow();
    await nextPaint();

    view.dispose();
    ctx.dispose();
    stateA.dispose();
    stateB.dispose();
    document.body.removeChild(host);
  });

  it('is a no-op when called with the current model', async () => {
    const ctx = createChatContext({ theme: DEFAULT_THEME });
    const stateA = createChatState(ctx, { uri: 'conv-a' });
    stateA.transcript.history.seed(generateMockTranscript(8, 4));

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:600px;';
    document.body.appendChild(host);

    const view = createChatView({ context: ctx, state: stateA, parent: host });
    await nextPaint();

    // Calling setModel with the same state should not throw or crash.
    expect(() => view.setModel(stateA)).not.toThrow();
    await nextPaint();

    view.dispose();
    ctx.dispose();
    stateA.dispose();
    document.body.removeChild(host);
  });

  it('continues rendering streaming updates on the new model after swap', async () => {
    const ctx = createChatContext({ theme: DEFAULT_THEME });
    const stateA = createChatState(ctx, { uri: 'conv-a' });
    const stateB = createChatState(ctx, { uri: 'conv-b' });
    stateA.transcript.history.seed(generateMockTranscript(6, 5));
    stateB.transcript.history.seed(generateMockTranscript(6, 6));

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:600px;';
    document.body.appendChild(host);

    const view = createChatView({ context: ctx, state: stateA, parent: host });
    await nextPaint();

    view.setModel(stateB);
    await nextPaint();

    // Stream into stateB after the swap — should not crash.
    expect(() => {
      stateB.transcript.activeTurn.set(
        {
          id: 'active-turn-b',
          seq: 99,
          initiator: 'agent',
          items: [
            {
              kind: 'message',
              id: 'msg-1',
              seq: 0,
              role: 'assistant',
              text: 'Hello from model B',
            },
          ],
        },
        'generating'
      );
    }).not.toThrow();
    await nextPaint();

    expect(() => {
      stateB.transcript.activeTurn.commit('done');
    }).not.toThrow();
    await nextPaint();

    view.dispose();
    ctx.dispose();
    stateA.dispose();
    stateB.dispose();
    document.body.removeChild(host);
  });

  it('survives rapid model thrashing without error', async () => {
    const ctx = createChatContext({ theme: DEFAULT_THEME });
    const states = Array.from({ length: 3 }, (_, i) => {
      const s = createChatState(ctx, { uri: `conv-${i}` });
      s.transcript.history.seed(generateMockTranscript(10, i + 7));
      return s;
    });

    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:600px;';
    document.body.appendChild(host);

    const view = createChatView({ context: ctx, state: states[0], parent: host });
    await nextPaint();

    // Thrash through 30 switches.
    const errors: string[] = [];
    for (let i = 0; i < 30; i++) {
      try {
        view.setModel(states[i % states.length]);
      } catch (e) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
    await nextPaint();

    expect(errors).toHaveLength(0);

    view.dispose();
    ctx.dispose();
    for (const s of states) s.dispose();
    document.body.removeChild(host);
  });
});

describe('compact transcript activity', () => {
  const assistantReply = {
    kind: 'message',
    id: 'answer',
    seq: 100,
    role: 'assistant',
    text: 'Here is the final answer',
  } as const;

  it('folds streaming reasoning and tools and keeps the disclosure open through completion', async () => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:840px;height:720px;';
    document.body.append(host);
    const view = createChatView({ context, state, parent: host, compactActivity: true });
    const tools = Array.from({ length: 28 }, (_, i) => ({
      kind: 'read-tool-call' as const,
      id: `read-${i}`,
      seq: i + 2,
      toolCallId: `call-${i}`,
      title: `Inspect file ${i + 1}`,
      status: i === 27 ? ('running' as const) : ('done' as const),
    }));
    const turn: TranscriptTurn = {
      id: 'activity-turn',
      seq: 0,
      initiator: 'user',
      startedAt: Date.now() - 62_000,
      items: [
        { kind: 'message', id: 'question', seq: 0, role: 'user', text: 'Inspect the repository' },
        {
          kind: 'thinking',
          id: 'reasoning',
          segmentId: 'reasoning',
          seq: 1,
          text: 'Inspecting',
          status: 'done',
          startedAt: 0,
        },
        ...tools,
      ],
    };
    const header = () =>
      host.querySelector<HTMLElement>(
        ':is([data-activity-group="work"], [data-activity-group="turn"]) > [data-collapse-id]'
      );
    try {
      state.transcript.activeTurn.set(turn, 'generating');
      await expect.poll(() => header()?.textContent).toContain('Inspect file 28');
      const workingLabel = () => host.textContent?.match(/Working for [\dmsh ]+/)?.[0].trim();
      expect(workingLabel()).toMatch(/^Working for 1m \d+s$/);
      const initialLabel = workingLabel();
      await expect.poll(workingLabel, { timeout: 2_500 }).not.toBe(initialLabel);
      expect(header()?.getAttribute('aria-expanded')).toBe('false');
      expect(host.querySelector('[data-activity-details]')).toBeNull();

      state.transcript.activeTurn.set({
        ...turn,
        items: [
          ...turn.items.slice(0, 2),
          ...tools.map((tool) => ({ ...tool, status: 'done' as const })),
        ],
      });
      await expect.poll(() => header()?.textContent).toContain('Inspect file 28');
      expect(header()?.textContent).not.toContain('Worked so far');

      // Programmatic navigation opens the containing disclosure for a hidden item.
      view.scrollToItem('read-27');
      await expect.poll(() => header()?.getAttribute('aria-expanded')).toBe('true');
      const detail = host.querySelector<HTMLElement>('[data-activity-details]')!;
      expect(detail.clientHeight).toBeLessThanOrEqual(320);
      expect(detail.scrollHeight).toBeGreaterThan(detail.clientHeight);
      const target = detail.querySelector<HTMLElement>('[data-activity-item="read-27"]')!;
      await expect.poll(() => detail.scrollTop).toBeGreaterThan(0);
      expect(target.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        detail.getBoundingClientRect().bottom + 1
      );

      state.transcript.activeTurn.set({
        ...turn,
        durationMs: 62_000,
        items: [
          ...turn.items.slice(0, 2),
          ...tools.map((tool) => ({ ...tool, status: 'done' as const })),
          assistantReply,
        ],
      });
      state.transcript.activeTurn.commit('done');
      await expect.poll(() => header()?.textContent).toContain('Worked for 1m 2s');
      expect(workingLabel()).toBeUndefined();
      expect(header()?.getAttribute('aria-expanded')).toBe('true');
      header()?.focus();
      await userEvent.keyboard('{Enter}');
      await expect.poll(() => header()?.getAttribute('aria-expanded')).toBe('false');
      expect(host.textContent).toContain(assistantReply.text);
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  });

  it('shows one-line thoughts directly and expands longer reasoning on demand', async () => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:840px;height:620px;';
    document.body.append(host);
    const view = createChatView({ context, state, parent: host, compactActivity: true });
    const brief = 'Offering available options';
    const preview = 'Checking the fallback behavior';
    const detail =
      'The fallback should keep the original selection until the user picks a replacement.';
    const thought = {
      kind: 'thinking',
      status: 'done',
      startedAt: 0,
      durationMs: 200,
    } as const;

    try {
      state.transcript.history.seed([
        {
          id: 'thought-turn',
          seq: 0,
          initiator: 'user',
          outcome: { kind: 'done' },
          items: [
            { ...thought, id: 'brief', segmentId: 'brief', seq: 1, text: `**${brief}**` },
            {
              ...thought,
              id: 'long',
              segmentId: 'long',
              seq: 2,
              text: `**${preview}**\n\n${detail}`,
            },
            assistantReply,
          ],
        },
      ]);

      const fold = () =>
        host.querySelector<HTMLElement>('[data-activity-group="turn"] > [data-collapse-id]');
      await expect.poll(() => fold()?.textContent).toContain('Worked');
      expect(host.textContent).not.toContain(brief);

      fold()?.click();
      await expect.poll(() => host.textContent).toContain(brief);
      expect(host.querySelector('[data-collapse-id="brief"]')).toBeNull();
      const long = host.querySelector<HTMLElement>('[data-collapse-id="long"]');
      expect(long?.textContent).toContain(preview);
      expect(long?.getAttribute('aria-expanded')).toBe('false');
      expect(host.textContent).not.toContain(detail);

      long?.click();
      await expect.poll(() => host.textContent).toContain(detail);
      expect(long?.getAttribute('aria-expanded')).toBe('true');
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  });

  it('reveals commands directly and moves progress messages into the settled turn fold', async () => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:840px;height:720px;';
    document.body.append(host);
    const view = createChatView({ context, state, parent: host, compactActivity: true });
    const progress = 'I will inspect the entry point.';
    const followup = 'I found the entry point and am checking the imports.';
    const commands = ['cat package.json', 'ls src'].map((command, i) => ({
      kind: 'execute-tool-call' as const,
      id: `command-${i}`,
      seq: i + 2,
      toolCallId: `call-${i}`,
      title: 'Run command',
      status: 'done' as const,
      command,
      outputText: `Command ${i} output`,
    }));
    const turn: TranscriptTurn = {
      id: 'tool-run-turn',
      seq: 0,
      initiator: 'user',
      items: [
        { kind: 'message', id: 'prompt', seq: 0, role: 'user', text: 'Find the entry point' },
        { kind: 'message', id: 'progress', seq: 1, role: 'assistant', text: progress },
        {
          kind: 'tool-group',
          id: 'command-group',
          seq: 2,
          groupKind: 'tool-run',
          status: 'done',
          label: 'Ran 2 commands',
          children: commands,
        },
        { kind: 'message', id: 'followup', seq: 4, role: 'assistant', text: followup },
      ],
    };

    const commandIdsInDetails = () =>
      Array.from(
        host.querySelectorAll<HTMLElement>('[data-activity-details] [data-collapse-id]')
      ).map((node) => node.dataset.collapseId);
    const header = (group: 'work' | 'turn') =>
      host.querySelector<HTMLElement>(`[data-activity-group="${group}"] > [data-collapse-id]`);

    try {
      state.transcript.activeTurn.set(turn, 'generating');
      await expect.poll(() => header('work')?.textContent).toContain('Ran 2 commands');
      expect(host.textContent).toContain(progress);
      header('work')?.click();
      await expect.poll(commandIdsInDetails).toEqual(['command-0', 'command-1']);
      expect(host.querySelector('[data-activity-details]')?.textContent).not.toContain(
        'Ran 2 commands'
      );
      await nextPaint();
      const lastCommand = host.querySelector<HTMLElement>('[data-collapse-id="command-1"]')!;
      const commandList = host.querySelector('[data-activity-details]')!;
      expect(lastCommand.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        commandList.getBoundingClientRect().bottom
      );

      header('work')?.click();
      await nextPaint();
      expect(host.querySelector('[data-activity-details]')).toBeNull();

      state.transcript.activeTurn.set({ ...turn, items: [...turn.items, assistantReply] });
      state.transcript.activeTurn.commit('done');
      await expect.poll(() => header('turn')?.textContent).toContain('Worked');
      expect(host.querySelectorAll('[data-activity-group]')).toHaveLength(1);
      expect(host.textContent).toContain(assistantReply.text);
      expect(host.textContent).not.toContain(progress);
      expect(host.textContent).not.toContain(followup);

      header('turn')?.click();
      await expect.poll(commandIdsInDetails).toEqual(['command-0', 'command-1']);
      const details = host.querySelector('[data-activity-details]')!;
      expect(details.textContent).toContain(progress);
      expect(details.textContent).toContain(followup);
      expect(details.textContent).not.toContain(assistantReply.text);
      details.querySelector<HTMLElement>('[data-collapse-id="command-1"]')?.click();
      await expect.poll(() => details.textContent).toContain('Command 1 output');
      expect(details.querySelector('[data-collapse-id="command-1"]')?.textContent).toContain(
        'ls src'
      );
      expect(details.textContent).toContain('$ ls src');
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  });

  it('updates reused message rows when completed history arrives after the next turn starts', async () => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:840px;height:720px;';
    document.body.append(host);
    const view = createChatView({ context, state, parent: host, compactActivity: true });
    const commands = ['Run command', 'Wait for command'].map((title, index) => ({
      kind: 'execute-tool-call' as const,
      id: `tool-${index}`,
      seq: index + 1,
      toolCallId: `call-${index}`,
      title,
      command: title,
      status: 'done' as const,
    }));
    const first: TranscriptTurn = {
      id: 'command-turn',
      seq: 0,
      initiator: 'user',
      items: [
        { kind: 'message', id: 'command-user', seq: 0, role: 'user', text: 'Run a command' },
        ...commands,
      ],
    };
    const next: TranscriptTurn = {
      id: 'follow-up-turn',
      seq: 1,
      initiator: 'user',
      items: [{ kind: 'message', id: 'follow-up-user', seq: 0, role: 'user', text: 'Hello' }],
    };
    const start = { generation: 'handoff', historyRevision: 0, lastCommittedTurnSeq: null };
    const handoff = { ...start, historyRevision: 1, lastCommittedTurnSeq: 0 };
    const coverage = { fromSeq: null, beforeSeq: null };
    const row = (index: number) => host.querySelector<HTMLElement>(`[data-index="${index}"]`);
    const userCard = (id: string) =>
      host.querySelector<HTMLElement>(`[data-chat-canvas] [data-user-card="${id}"]`);

    try {
      state.transcript.applyPage({
        kind: 'available',
        turns: [],
        nextCursor: null,
        position: start,
        coverage,
      });
      state.transcript.observe({ ...start, activeTurn: first });
      await nextPaint();
      state.transcript.observe({ ...handoff, activeTurn: next });
      await expect
        .poll(() => row(2)?.querySelector('[data-user-card="follow-up-user"]'))
        .toBeTruthy();
      await expect.poll(() => row(3)?.textContent).toContain('Working');

      state.transcript.applyPage({
        kind: 'available',
        turns: [{ ...first, outcome: { kind: 'done' }, items: [...first.items, assistantReply] }],
        nextCursor: null,
        position: handoff,
        coverage,
      });

      await expect.poll(() => row(2)?.textContent).toContain(assistantReply.text);
      await nextPaint();
      expect(row(2)?.querySelector('[data-user-card]')).toBeNull();
      const firstCard = userCard('command-user')!.getBoundingClientRect();
      const nextCard = userCard('follow-up-user')!.getBoundingClientRect();
      expect(nextCard.left).toBe(firstCard.left);
      expect(nextCard.width).toBe(firstCard.width);
      expect(nextCard.top).toBeGreaterThanOrEqual(row(2)!.getBoundingClientRect().bottom - 0.1);
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  });

  it('keeps the settled work row in view when the anchor moves into its disclosure', async () => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:840px;height:340px;';
    document.body.append(host);
    const view = createChatView({ context, state, parent: host, compactActivity: true });
    const turn: TranscriptTurn = {
      id: 'anchor-turn',
      seq: 0,
      initiator: 'user',
      items: [
        { kind: 'message', id: 'question', seq: 0, role: 'user', text: 'Inspect the repository' },
        {
          kind: 'message',
          id: 'progress',
          seq: 1,
          role: 'assistant',
          text: 'Inspecting the build configuration',
        },
        {
          kind: 'read-tool-call',
          id: 'read-config',
          seq: 2,
          toolCallId: 'read-config',
          title: 'Read configuration',
          status: 'done',
        },
        { ...assistantReply, text: assistantReply.text.repeat(160) },
      ],
    };

    try {
      state.transcript.activeTurn.set(turn, 'generating');
      await nextPaint();
      view.scrollToItem('progress');
      await nextPaint();
      await expect.poll(() => state.scroll.get()).toMatchObject({ itemId: 'progress' });

      state.transcript.activeTurn.commit('done');
      const fold = () => host.querySelector<HTMLElement>('[data-activity-group="turn"]');
      await expect
        .poll(() => state.scroll.get())
        .toMatchObject({
          kind: 'anchor',
          itemId: 'anchor-turn:work:read-config',
        });
      const top = fold()!.getBoundingClientRect().top;
      expect(top).toBeGreaterThanOrEqual(-1);
      expect(top).toBeLessThan(60);
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  });

  it('keeps a subagent batch visible while a child runs and folds it once all settle', async () => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:840px;height:620px;';
    document.body.append(host);
    const opened: string[] = [];
    const view = createChatView({
      context,
      state,
      parent: host,
      compactActivity: true,
      commands: { onOpenSubagent: ({ sessionId }) => opened.push(sessionId) },
    });
    const one = {
      kind: 'subagent-session',
      id: 'first-child',
      seq: 1,
      sessionId: 'session-one',
      title: 'Review test coverage',
      state: 'idle',
      outcome: 'completed',
      startedAt: 0,
      endedAt: 1000,
    } as const;
    const two = {
      ...one,
      id: 'second-child',
      seq: 2,
      sessionId: 'session-two',
      title: 'Review authentication',
      state: 'running',
      outcome: undefined,
      endedAt: undefined,
    } as const;
    const late = {
      ...one,
      id: 'late-child',
      seq: 101,
      sessionId: 'session-late',
      title: 'Late review',
    };
    const turn: TranscriptTurn = {
      id: 'subagent-turn',
      seq: 0,
      initiator: 'user',
      items: [one, two, assistantReply, late],
      outcome: { kind: 'done' },
    };
    const batch = () =>
      host.querySelector<HTMLElement>('[data-activity-group="subagents"] [data-collapse-id]');
    try {
      state.transcript.history.seed([turn]);
      await expect.poll(() => batch()?.textContent).toContain('2 subagents · 1 running');
      batch()?.click();
      const child = await waitFor(() =>
        host.querySelector<HTMLButtonElement>('[data-subagent-session="session-two"]')
      );
      child?.click();
      expect(opened).toEqual(['session-two']);
      expect(host.querySelector('[data-subagent-session="session-late"]')).not.toBeNull();

      state.transcript.history.seed([
        {
          ...turn,
          items: [one, { ...two, state: 'idle', outcome: 'failed' }, assistantReply, late],
        },
      ]);
      const settled = () =>
        host.querySelector<HTMLElement>('[data-activity-group="turn"] > [data-collapse-id]');
      await expect.poll(() => settled()?.textContent).toContain('Worked');
      expect(settled()?.querySelector('[aria-label="error"]')).not.toBeNull();
      expect(host.querySelector('[data-subagent-session="session-two"]')).toBeNull();
      expect(host.querySelector('[data-subagent-session="session-late"]')).not.toBeNull();

      settled()?.click();
      const completedChild = await waitFor(() =>
        host.querySelector<HTMLButtonElement>('[data-subagent-session="session-two"]')
      );
      completedChild?.click();
      expect(opened).toEqual(['session-two', 'session-two']);
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  });

  it('keeps an open streaming activity section open on completion after a leading progress message', async () => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:840px;height:720px;';
    document.body.append(host);
    const view = createChatView({ context, state, parent: host, compactActivity: true });
    const progress = {
      kind: 'message' as const,
      id: 'progress-msg',
      seq: 1,
      role: 'assistant' as const,
      text: 'Let me check the files.',
    };
    const tools = [
      {
        kind: 'execute-tool-call' as const,
        id: 'exec-1',
        seq: 2,
        toolCallId: 'call-exec-1',
        title: 'Run tests',
        command: 'pnpm test',
        output: 'all green',
        status: 'done' as const,
      },
      {
        kind: 'read-tool-call' as const,
        id: 'read-1',
        seq: 3,
        toolCallId: 'call-read-1',
        title: 'Read file',
        path: 'src/index.ts',
        status: 'done' as const,
      },
    ];
    const streamingTurn: TranscriptTurn = {
      id: 'progress-turn',
      seq: 0,
      initiator: 'user',
      items: [
        { kind: 'message', id: 'u1', seq: 0, role: 'user', text: 'Check tests' },
        progress,
        ...tools,
      ],
    };
    try {
      state.transcript.activeTurn.set(streamingTurn);
      const header = await waitFor(() =>
        host.querySelector<HTMLElement>('[data-activity-group="work"] > [data-collapse-id]')
      );
      header?.click();
      await expect.poll(() => host.textContent).toContain('pnpm test');

      state.transcript.activeTurn.set(null);
      state.transcript.history.seed([
        {
          ...streamingTurn,
          items: [...streamingTurn.items, assistantReply],
          outcome: { kind: 'done' },
        },
      ]);
      await expect
        .poll(() =>
          host
            .querySelector<HTMLElement>('[data-activity-group="turn"] > [data-collapse-id]')
            ?.getAttribute('aria-expanded')
        )
        .toBe('true');
      expect(host.textContent).toContain('pnpm test');
    } finally {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    }
  });
});
