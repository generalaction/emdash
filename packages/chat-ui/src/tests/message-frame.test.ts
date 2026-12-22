import type * as schedulerModule from '@components/engine/frame-scheduler';
import { proseBlockDef } from '@components/rows/markdown/prose/prose.def';
import { tableBlockDef } from '@components/rows/markdown/table/table.def';
/** @vitest-environment jsdom */
import type * as parser from '@core/markdown/parse';
import { afterEach, expect, it, vi } from 'vitest';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import { createChatState } from '@/state/chat-state';

const calls = vi.hoisted(() => [] as string[]);
// Count row work separately from the geometry tick: cancelling a row job
// must not cancel the shared tick that another row or scroll event may need.
const jobs = vi.hoisted(() => new Set<symbol>());
vi.mock('@components/engine/frame-scheduler', async (original) => {
  const mod = await original<typeof schedulerModule>();
  return {
    ...mod,
    createFrameScheduler(phases: schedulerModule.FrameSchedulerPhases) {
      const scheduler = mod.createFrameScheduler(phases);
      const present = scheduler.present;
      scheduler.present = (run, mounting) => {
        const job = Symbol();
        jobs.add(job);
        const cancel = present(() => {
          jobs.delete(job);
          run();
        }, mounting);
        return () => {
          jobs.delete(job);
          cancel();
        };
      };
      return scheduler;
    },
  };
});
vi.mock('@core/markdown/parse', async (original) => {
  const mod = await original<typeof parser>();
  return {
    ...mod,
    parseMarkdownToBlocks(...args: Parameters<typeof mod.parseMarkdownToBlocks>) {
      if (args[0] === 'answer') calls.push(args[1]);
      return mod.parseMarkdownToBlocks(...args);
    },
  };
});

afterEach(() => {
  Reflect.deleteProperty(document, 'fonts');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  calls.length = 0;
  jobs.clear();
});

function mount(withRaf = true) {
  const callbacks = new Map<number, FrameRequestCallback>();
  let token = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    callbacks.set(++token, cb);
    return token;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => callbacks.delete(id));
  if (!withRaf) {
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);
  }
  vi.stubGlobal('requestIdleCallback', () => 1);
  vi.stubGlobal('cancelIdleCallback', () => {});
  let resizeProbe: (() => void) | undefined;
  let width = 800;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: () => void) {}
      observe(el: Element) {
        if (el.hasAttribute('data-chat-width-probe')) resizeProbe = this.callback;
      }
      disconnect() {}
    }
  );
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Object.defineProperty(document, 'fonts', { configurable: true, value: { load: async () => [] } });
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return { measureText: (s: string) => ({ width: s.length * 7 }) };
      }
    }
  );
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(500);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 0, width, 500)
  );
  function frame() {
    const queued = [...callbacks];
    for (const [id, cb] of queued) if (callbacks.delete(id)) cb(performance.now());
  }
  const context = createChatContext();
  const state = createChatState(context);
  state.transcript.history.seed([
    {
      id: 'question',
      seq: 0,
      initiator: 'user',
      items: [{ kind: 'message', role: 'user', seq: 0, id: 'prompt', text: 'Question' }],
    },
  ]);
  const host = document.createElement('div');
  document.body.append(host);
  const stop = vi.fn(() => state.transcript.activeTurn.commit('cancelled'));
  const view = createChatView({
    context,
    state,
    parent: host,
    stickToBottom: true,
    commands: { onStop: stop },
  });
  const replacement = createChatState(context);
  const send = (text: string, model = state) =>
    model.transcript.activeTurn.set({
      id: 'turn',
      seq: 1,
      initiator: 'agent',
      items: [{ kind: 'message', role: 'assistant', seq: 1, id: 'answer', text }],
    });
  const painted = () => host.querySelector('[data-block-id="answer#0"]')?.textContent;
  const dispose = () => {
    view.dispose();
    replacement.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  };
  return {
    callbacks,
    frame,
    context,
    state,
    host,
    stop,
    view,
    replacement,
    send,
    painted,
    dispose,
    resize(w: number) {
      width = w;
      resizeProbe!();
    },
  };
}

const prompt = {
  kind: 'message',
  role: 'user',
  seq: 0,
  id: 'active-prompt',
  text: 'Start',
} as const;
const answer = (text: string) =>
  ({ kind: 'message', role: 'assistant', seq: 1, id: 'answer', text }) as const;
const tool = () => ({
  id: 'read',
  seq: 0,
  kind: 'read-tool-call' as const,
  toolCallId: 'call',
  title: 'Read file',
  status: 'done' as const,
  locations: [],
});

it('remounts the same row id when a read tool gains a location and changes kind', () => {
  const { state, host, frame, dispose } = mount();
  const read = tool();
  const turn = { id: 'turn', seq: 1, initiator: 'agent' } as const;
  const row = () => host.querySelector('[data-index="1"]');
  try {
    state.transcript.activeTurn.set({ ...turn, items: [read] });
    frame();
    const generic = row();
    expect(generic).not.toBeNull();
    // Both segmenters produce read#self; only the kind changes (tool → file-op).
    state.transcript.activeTurn.set({
      ...turn,
      items: [{ ...read, locations: [{ path: '/src/example.ts' }] }],
    });
    frame();
    expect(row()?.textContent).toContain('example.ts');
    expect(row()).not.toBe(generic);
  } finally {
    dispose();
  }
});

it('reparses the same streaming row at the same index when its owner changes', () => {
  const { state, replacement, view, host, send, frame, dispose } = mount();
  state.transcript.history.seed([]); // answer#self is index 0 in both live models.
  const block = () => host.querySelector('[data-index="0"] [data-block-id="answer#0"]');
  try {
    send('same prefix');
    frame();
    expect(block()?.textContent).toBe('same prefix');
    send('same prefix', replacement);
    calls.length = 0;
    view.setModel(replacement);
    frame();
    expect(block()?.textContent).toBe('same prefix');
    expect(calls).toEqual(['same prefix']); // Cannot reuse the outgoing owner's parsed tail.
  } finally {
    dispose();
  }
});

it('reuses the index after a user prompt for Working → message → Working', () => {
  const { state, host, frame, painted, dispose } = mount();
  const deliver = (text?: string) =>
    state.transcript.activeTurn.set({
      id: 'turn',
      seq: 1,
      initiator: 'user',
      items: text === undefined ? [prompt] : [prompt, answer(text)],
    });
  try {
    deliver();
    frame();
    expect(host.querySelector('[data-index="2"]')?.textContent).toContain('Working…');
    deliver('first');
    frame();
    expect(painted()).toBe('first');
    deliver();
    frame();
    expect(host.querySelector('[data-index="2"]')?.textContent).toContain('Working…');
    expect(painted()).toBeUndefined();
  } finally {
    dispose();
  }
});

it('prepends history across kinds in an already mounted index', () => {
  const { state, host, frame, dispose } = mount();
  try {
    state.transcript.history.seed([
      {
        id: 't2',
        seq: 2,
        initiator: 'agent',
        items: [tool()],
      },
    ]);
    frame();
    expect(host.querySelector('[data-index="0"]')).not.toBeNull();
    state.transcript.history.prepend([
      { id: 't1', seq: 1, initiator: 'agent', items: [answer('older')] },
    ]);
    frame();
    expect(host.querySelector('[data-index="0"] [data-block-id="answer#0"]')?.textContent).toBe(
      'older'
    );
  } finally {
    dispose();
  }
});

it('replaces an already painted assistant with Working at the same index', () => {
  const { state, host, frame, dispose, painted } = mount();
  const turn = { id: 'turn', seq: 1, initiator: 'user' as const };
  try {
    state.transcript.activeTurn.set({ ...turn, items: [prompt, answer('already painted')] });
    frame();
    frame();
    expect(painted()).toBe('already painted');
    state.transcript.activeTurn.set({ ...turn, items: [prompt] });
    frame();
    expect(host.querySelector('[data-index="2"]')?.textContent).toContain('Working…');
    expect(painted()).toBeUndefined();
  } finally {
    dispose();
  }
});

it('draws the latest streaming text once per frame and never overwrites a stopped turn', () => {
  const { state, host, frame, send, stop, painted, view, replacement, dispose } = mount();
  try {
    state.transcript.activeTurn.set({
      id: 'turn',
      seq: 1,
      initiator: 'user',
      items: [{ kind: 'message', role: 'user', seq: 0, id: 'active-prompt', text: 'Start' }],
    });
    for (let i = 0; i < 4; i++) frame();
    expect(host.textContent).toContain('Working…');
    for (const text of ['s', 'se', 'see', 'seed']) send(text);
    expect(calls).toEqual([]);
    frame();
    expect(calls).toEqual(['seed']);
    expect(painted()).toBe('seed');
    expect(host.textContent).not.toContain('Working…');
    calls.length = 0;
    for (const text of ['A', 'AB', 'ABC', 'ABCD']) send(text);
    expect(calls).toEqual([]);
    frame();
    expect(calls).toEqual(['ABCD']);
    expect(painted()).toBe('ABCD');
    const scroll = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
    const before = scroll.scrollTop;
    send('long\n'.repeat(60) + 'tail');
    for (let i = 0; i < 4; i++) frame();
    expect(scroll.scrollTop).toBeGreaterThan(before);
    send('last without another delivery');
    frame();
    expect(painted()).toBe('last without another delivery');
    for (let i = 0; i < 3; i++) frame();
    expect(host.querySelector('[aria-label="Copy message"]')).toBeNull();
    send('final\n\n**committed**');
    const button = host.querySelector<HTMLButtonElement>('button[aria-label*="Stop" i]');
    expect(button).not.toBeNull();
    button!.click();
    expect(stop).toHaveBeenCalledOnce();
    expect(state.transcript.state.turnStatus).toBe('cancelled');
    frame();
    frame();
    expect(painted()).toBe('final');
    expect(host.querySelector('[data-block-id="answer#1"]')?.textContent).toBe('committed');
    expect(host.querySelector('button[aria-label*="Stop" i]')).toBeNull();
    expect(host.querySelector('[aria-label="Copy message"]')).not.toBeNull();
    expect(state.scroll.get().kind).toBe('tail');
    send('new model', replacement);
    view.setModel(replacement);
    frame();
    expect(painted()).toBe('new model');
    send('never render after detaching', replacement);
    view.setModel(state); // same message ID, different parse cache
    frame();
    expect(painted()).toBe('final');
    expect(calls).not.toContain('never render after detaching');
  } finally {
    dispose();
  }
});

it('draws a newly visible message on its first frame, then projects each new height in that frame', () => {
  const { state, host, frame, dispose } = mount();
  const deliver = (lines: number) =>
    state.transcript.activeTurn.set({
      id: 'turn',
      seq: 1,
      initiator: 'agent',
      items: [
        answer('line\n'.repeat(lines - 1) + 'end'),
        { ...answer('below'), seq: 2, id: 'below' },
      ],
    });
  const geometry = () => ({
    block: parseFloat(host.querySelector<HTMLElement>('[data-block-id="answer#0"]')!.style.height),
    canvas: parseFloat(host.querySelector<HTMLElement>('[data-chat-canvas]')!.style.height),
    top: host.querySelector<HTMLElement>('[data-chat-scroll]')!.scrollTop,
    below: Number(
      host
        .querySelector<HTMLElement>('[data-index="2"]')!
        .style.transform.match(/translateY\(([-.\d]+)px\)/)?.[1]
    ),
  });
  try {
    frame();
    deliver(40);
    frame();
    const first = geometry(); // New virtual index, not previously mounted.
    frame();
    expect(geometry()).toEqual(first);
    let prev = first;
    for (const n of [60, 80, 100]) {
      deliver(n);
      frame(); // No extra settle frames between deliveries.
      const current = geometry();
      const growth = current.block - prev.block;
      expect(growth).toBeGreaterThan(0);
      for (const k of ['canvas', 'top', 'below'] as const)
        expect(current[k] - prev[k], k).toBe(growth);
      prev = current;
    }
    frame();
    expect(geometry()).toEqual(prev);
  } finally {
    dispose();
  }
});

it('keeps only the latest unpainted prefix while frames are paused and draws it on visibility regain', () => {
  const { state, frame, send, painted, callbacks, dispose } = mount();
  try {
    send('visible');
    frame();
    frame();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    calls.length = 0;
    for (let i = 1; i <= 50; i++) {
      send(`chunk ${i}`);
      expect(jobs.size).toBe(1);
      expect(callbacks.size).toBe(1);
    }
    expect(calls).toEqual([]);
    expect(painted()).toBe('visible');
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    frame();
    expect(calls).toEqual(['chunk 50']);
    expect(painted()).toBe('chunk 50');
    expect(state.scroll.get().kind).toBe('tail');
  } finally {
    dispose();
  }
});

it.each(['done', 'stop', 'error', 'kind change', 'unmount'] as const)(
  'cancels the pending publication on %s without waiting for a frame',
  (end) => {
    const { state, view, host, frame, send, painted, dispose } = mount();
    try {
      send('initial');
      frame();
      send('received');
      expect(jobs.size).toBe(1);
      if (end === 'done') state.transcript.activeTurn.commit('done');
      if (end === 'stop')
        host.querySelector<HTMLButtonElement>('button[aria-label="Stop generating"]')!.click();
      if (end === 'error')
        state.transcript.history.replace([
          { ...state.transcript.activeTurn.get()!, outcome: { kind: 'error' } },
        ]);
      if (end === 'kind change')
        state.transcript.activeTurn.set({
          id: 'turn',
          seq: 1,
          initiator: 'agent',
          items: [tool()],
        });
      if (end === 'unmount') view.dispose();
      expect(jobs.size).toBe(0);
      const expected = end === 'kind change' || end === 'unmount' ? undefined : 'received';
      expect(painted()).toBe(expected); // even if the hidden page never ticks
      calls.length = 0;
      frame();
      expect(calls).toEqual([]);
      expect(painted()).toBe(expected);
    } finally {
      dispose();
    }
  }
);

it('uses the latest transcript on reattaching a chat that streamed in the background', () => {
  const { state, view, replacement, frame, send, painted, dispose } = mount();
  try {
    send('attached');
    frame();
    send('pending at switch');
    view.setModel(replacement);
    calls.length = 0;
    for (let i = 0; i < 50; i++) send(`background ${i}`);
    expect(jobs.size).toBe(0);
    expect(calls).toEqual([]);
    view.setModel(state);
    frame();
    expect(painted()).toBe('background 49');
    expect(calls).toEqual(['background 49']);
  } finally {
    dispose();
  }
});

it('keeps the mounted parsed block across sibling changes, not across width or typography measurements', () => {
  const { state, context, host, frame, resize, dispose } = mount();
  const measure = vi.spyOn(proseBlockDef, 'measure');
  const layouts = () => measure.mock.calls.filter(([b]) => b.id === 'answer#0').length;
  const block = () => host.querySelector<HTMLElement>('[data-block-id="answer#0"]')!;
  const send = (sibling: string) =>
    state.transcript.activeTurn.set({
      id: 'turn',
      seq: 1,
      initiator: 'agent',
      items: [
        answer('several short words '.repeat(24)),
        { ...answer(sibling), seq: 2, id: 'other' },
      ],
    });
  try {
    send('sibling');
    frame();
    const wide = block();
    const h = parseFloat(wide.style.height);
    calls.length = 0;
    measure.mockClear();
    send('sibling changed');
    frame();
    expect(block()).toBe(wide);
    expect(layouts()).toBe(0);
    resize(200);
    frame();
    expect(parseFloat(block().style.height)).toBeGreaterThan(h);
    expect(layouts()).toBe(1);
    context.sharedCaches.clearTextMeasure();
    context.bumpEpoch(); // font load
    frame();
    expect(layouts()).toBe(2);
    const narrowHeight = parseFloat(block().style.height);
    const old = context.theme.fonts.body.lineHeight;
    try {
      context.theme.fonts.body.lineHeight = old + 10;
      context.bumpEpoch(); // theme typography invalidation
      frame();
      expect(layouts()).toBe(3);
      expect(parseFloat(block().style.height)).toBeGreaterThan(narrowHeight);
    } finally {
      context.theme.fonts.body.lineHeight = old;
    }
    expect(calls).toEqual([]);
  } finally {
    dispose();
  }
});

it.each(['paragraph', 'table'] as const)(
  'parses and lays out only the selected %s prefix per frame',
  (shape) => {
    const { send, frame, painted, dispose } = mount();
    const measure = vi.spyOn(shape === 'table' ? tableBlockDef : proseBlockDef, 'measure');
    try {
      send('');
      frame();
      let text = shape === 'table' ? '| n | value |\n| --- | --- |' : '';
      for (let n = 1; n <= 250; n += 10) {
        for (let i = n; i < n + 10; i++) {
          if (text) text += '\n';
          text += shape === 'table' ? `| ${i} | ${i * i} |` : `M${i}: the lazy dog sleeps`;
          send(text);
        }
        expect(calls).toEqual([]);
        frame();
        expect(calls.length).toBeLessThanOrEqual(1);
        expect(calls.every((prefix) => prefix === text)).toBe(true);
        expect(measure.mock.calls.filter(([b]) => b.id === 'answer#0').length).toBeLessThanOrEqual(
          1
        );
        const last = n + 9;
        expect(
          painted()?.endsWith(
            shape === 'table' ? String(last * last) : `M${last}: the lazy dog sleeps`
          )
        ).toBe(true);
        calls.length = 0;
        measure.mockClear();
      }
    } finally {
      dispose();
    }
  }
);

it('uses the transcript scheduler fallback when rAF is unavailable', () => {
  vi.useFakeTimers();
  try {
    const { send, painted, dispose } = mount(false);
    try {
      send('without rAF');
      vi.advanceTimersByTime(32);
      expect(painted()).toBe('without rAF');
      send('next');
      send('last');
      vi.advanceTimersByTime(16);
      expect(painted()).toBe('last');
      expect(calls).toEqual(['without rAF', 'last']);
    } finally {
      dispose();
    }
  } finally {
    vi.useRealTimers();
  }
});
