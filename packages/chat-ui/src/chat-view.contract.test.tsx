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
        'Command'
      );
      expect(details.textContent?.match(/ls src/g)).toHaveLength(1);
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
          itemId: 'anchor-turn:work:progress',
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
});
