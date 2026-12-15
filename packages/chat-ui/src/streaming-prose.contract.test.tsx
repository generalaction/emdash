import { CachesContext } from '@components/contexts/CachesContext';
import { CommandsContext } from '@components/contexts/CommandsContext';
import { StreamContext, type StreamAnimation } from '@components/contexts/StreamContext';
import { ThemeContext } from '@components/contexts/ThemeContext';
import { Prose } from '@components/rows/markdown/prose/Prose';
import { createChatCaches } from '@core/caches';
import type { ProseLaidOut } from '@core/layout/layout-types';
import type { InlineRun } from '@core/markdown/document';
import { DEFAULT_THEME } from '@core/theme';
import { createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import type { TranscriptTurn } from '@/model';
import { createChatState } from '@/state/chat-state';
import { srOnly } from '@components/rows/message/message.css';
import { streamWord } from '@styles/effects.css';

const paint = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  );

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function assistantTurn(text: string): TranscriptTurn {
  return {
    id: 'stream-turn',
    seq: 1,
    initiator: 'agent',
    items: [{ kind: 'message', id: 'stream-msg', seq: 0, role: 'assistant', text }],
  };
}

function mountChat(width = 760, height = 500) {
  const context = createChatContext();
  const state = createChatState(context);
  const host = document.createElement('div');
  host.style.cssText = `position:fixed;top:0;left:0;width:${width}px;height:${height}px;`;
  document.body.append(host);
  const view = createChatView({ context, state, parent: host, stickToBottom: true });
  cleanups.push(() => {
    view.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  });
  return { host, state, view };
}

describe('streaming prose incremental rendering & correctness', () => {
  it('renders already-revealed fragments as plain text while animating only new words, preserving partial words and exact whitespace', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const caches = createChatCaches();
    const frontier = new Map<string, number>();
    const [streaming, setStreaming] = createSignal(true);
    const anim: StreamAnimation = {
      frontier,
      streaming,
      settledCount: () => 0,
    };

    const makeLayout = (
      line0Text: string,
      line1Text?: string
    ): { block: ProseLaidOut; runs: InlineRun[] } => {
      const runs: InlineRun[] = line1Text
        ? [{ kind: 'text', text: line0Text }, { kind: 'break' }, { kind: 'text', text: line1Text }]
        : [{ kind: 'text', text: line0Text }];
      const lines = [
        { top: 0, left: 0, fragments: [{ text: line0Text, x: 0, runIndex: 0 }] },
        ...(line1Text
          ? [{ top: 20, left: 0, fragments: [{ text: line1Text, x: 0, runIndex: 2 }] }]
          : []),
      ];
      return {
        runs,
        block: {
          kind: 'prose',
          id: 'p#0',
          top: 0,
          height: lines.length * 20,
          contentWidth: 400,
          lineHeight: 20,
          lines,
        },
      };
    };

    const [current, setCurrent] = createSignal(makeLayout('  alpha   be'));
    const dispose = render(
      () => (
        <ThemeContext.Provider value={() => DEFAULT_THEME}>
          <CachesContext.Provider value={caches}>
            <CommandsContext.Provider value={() => ({})}>
              <StreamContext.Provider value={anim}>
                <Prose block={current().block} runs={current().runs} variant="body" />
              </StreamContext.Provider>
            </CommandsContext.Provider>
          </CachesContext.Provider>
        </ThemeContext.Provider>
      ),
      host
    );
    cleanups.push(() => {
      dispose();
      host.remove();
    });

    // Mount 1: both words ("alpha", "be") are new -> animated; exact whitespace preserved.
    const blockEl = host.querySelector<HTMLElement>('[data-block-id="p#0"]')!;
    expect(blockEl.textContent).toBe('  alpha   be');
    expect(
      Array.from(blockEl.querySelectorAll(`.${streamWord}`)).map((el) => el.textContent)
    ).toEqual(['alpha', 'be']);
    expect(frontier.get('p#0')).toBe(2);

    // Mount 2: partial word completes ("be" -> "beta") and new word + arbitrary whitespace appended.
    // "alpha" and "beta" are below frontier (2) and stay plain text; only "gamma" animates.
    setCurrent(makeLayout('  alpha   beta\t  gamma  '));
    expect(blockEl.textContent).toBe('  alpha   beta\t  gamma  ');
    expect(
      Array.from(blockEl.querySelectorAll(`.${streamWord}`)).map((el) => el.textContent)
    ).toEqual(['gamma']);
    expect(frontier.get('p#0')).toBe(3);

    // Mount 3: line 0 is now completely revealed, line 1 has new words.
    // Line 0 must render as a single plain Text node (no per-word splitting).
    setCurrent(makeLayout('  alpha   beta\t  gamma  ', 'delta   epsilon'));
    const lineDivs = blockEl.querySelectorAll<HTMLElement>(':scope > div');
    expect(lineDivs).toHaveLength(2);
    const line0Span = lineDivs[0].querySelector('span')!;
    expect(line0Span.textContent).toBe('  alpha   beta\t  gamma  ');
    expect(line0Span.querySelectorAll('span')).toHaveLength(0);
    expect(line0Span.childNodes).toHaveLength(1);
    expect(line0Span.firstChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(
      Array.from(lineDivs[1].querySelectorAll(`.${streamWord}`)).map((el) => el.textContent)
    ).toEqual(['delta', 'epsilon']);

    // Mount 4: line 0 stays mounted by exact DOM identity when line 1 grows further.
    const line0ElBefore = lineDivs[0];
    setCurrent(makeLayout('  alpha   beta\t  gamma  ', 'delta   epsilon  zeta'));
    const lineDivsAfter = blockEl.querySelectorAll<HTMLElement>(':scope > div');
    expect(lineDivsAfter[0]).toBe(line0ElBefore);
    expect(
      Array.from(lineDivsAfter[1].querySelectorAll(`.${streamWord}`)).map((el) => el.textContent)
    ).toEqual(['zeta']);

    // Commit (streaming -> false): clears remaining streamWord spans while preserving line 0.
    setStreaming(false);
    expect(blockEl.querySelectorAll(`.${streamWord}`)).toHaveLength(0);
    expect(blockEl.querySelectorAll<HTMLElement>(':scope > div')[0]).toBe(line0ElBefore);
    expect(blockEl.textContent).toBe('  alpha   beta\t  gamma  delta   epsilon  zeta');
  });

  it('reuses unchanged line DOM nodes in a growing single prose block and settled blocks across paragraphs', async () => {
    const { host, state } = mountChat();
    const lines = Array.from(
      { length: 12 },
      (_, i) => `M${String(i + 1).padStart(4, '0')}: the lazy dog sleeps`
    );
    state.transcript.activeTurn.set(assistantTurn(lines.slice(0, 6).join('\n')), 'generating');
    await paint();
    // Second update settles line 0..4 to plain text.
    state.transcript.activeTurn.set(assistantTurn(lines.slice(0, 8).join('\n')), 'generating');
    await paint();

    const blockEl = host.querySelector<HTMLElement>('[data-block-id="stream-msg#0"]')!;
    const line0Before = blockEl.querySelectorAll<HTMLElement>(':scope > div')[0];
    const line3Before = blockEl.querySelectorAll<HTMLElement>(':scope > div')[3];
    expect(line0Before.textContent).toBe('M0001: the lazy dog sleeps');

    // Append more lines into the same prose block.
    state.transcript.activeTurn.set(assistantTurn(lines.join('\n')), 'generating');
    await paint();

    const blockElAfter = host.querySelector<HTMLElement>('[data-block-id="stream-msg#0"]')!;
    expect(blockElAfter).toBe(blockEl);
    const divsAfter = blockElAfter.querySelectorAll<HTMLElement>(':scope > div');
    expect(divsAfter[0]).toBe(line0Before);
    expect(divsAfter[3]).toBe(line3Before);
    expect(blockElAfter.textContent).toContain('M0012: the lazy dog sleeps');

    // Now test settled blocks across blank lines (including a settled code block).
    const multi1 = 'First paragraph.\n\n```ts\nconst x = 1;\n```\n\nGrowing tail';
    state.transcript.activeTurn.set(assistantTurn(multi1), 'generating');
    await paint();
    const para0 = host.querySelector<HTMLElement>('[data-block-id="stream-msg#0"]')!;
    const code1 = host.querySelector<HTMLElement>('[data-block-id="stream-msg#1"]')!;
    expect(code1.textContent).toContain('const x = 1;');

    const multi2 = 'First paragraph.\n\n```ts\nconst x = 1;\n```\n\nGrowing tail with more words';
    state.transcript.activeTurn.set(assistantTurn(multi2), 'generating');
    await paint();
    expect(host.querySelector<HTMLElement>('[data-block-id="stream-msg#0"]')).toBe(para0);
    expect(host.querySelector<HTMLElement>('[data-block-id="stream-msg#1"]')).toBe(code1);
    expect(
      host.querySelector<HTMLElement>('[data-block-id="stream-msg#2"]')?.textContent
    ).toContain('with more words');
  });

  it('does not freeze a growing code fence mid-stream', async () => {
    const { host, state } = mountChat();
    state.transcript.activeTurn.set(assistantTurn('```ts\nconst a = 1;\n'), 'generating');
    await paint();

    const code1 = host.querySelector<HTMLElement>('[data-block-id="stream-msg#0"]')!;
    const h1 = code1.getBoundingClientRect().height;
    expect(code1.textContent).toContain('const a = 1;');

    state.transcript.activeTurn.set(
      assistantTurn('```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n'),
      'generating'
    );
    await paint();

    const code2 = host.querySelector<HTMLElement>('[data-block-id="stream-msg#0"]')!;
    const h2 = code2.getBoundingClientRect().height;
    expect(code2.textContent).toContain('const d = 4;');
    expect(h2).toBeGreaterThan(h1);
  });

  it('updates earlier line styles when late Markdown delimiters close across lines', async () => {
    const { host, state } = mountChat();
    state.transcript.activeTurn.set(
      assistantTurn('Lead **line one\nline two still open'),
      'generating'
    );
    await paint();

    const block = host.querySelector<HTMLElement>('[data-block-id="stream-msg#0"]')!;
    expect(block.textContent).toContain('**line one');
    const boldBefore = Array.from(block.querySelectorAll('span')).filter(
      (s) => Number(getComputedStyle(s).fontWeight) >= 600
    );
    expect(boldBefore).toHaveLength(0);

    // Closing delimiter arrives later and turns both lines bold, plus adds a link.
    state.transcript.activeTurn.set(
      assistantTurn('Lead **line one\nline two closed** and [docs](https://example.com)'),
      'generating'
    );
    await paint();

    const boldAfter = Array.from(block.querySelectorAll('span')).filter(
      (s) => Number(getComputedStyle(s).fontWeight) >= 600
    );
    expect(boldAfter.map((s) => s.textContent).join(' ')).toContain('line one');
    expect(boldAfter.map((s) => s.textContent).join(' ')).toContain('line two closed');
    const link = block.querySelector<HTMLAnchorElement>('a');
    expect(link?.getAttribute('href')).toBe('https://example.com');
    expect(link?.textContent).toBe('docs');
  });

  it('reflows naturally on resize, preserves scroll-away/return, keeps tail after commit, and supports selection and srOnly mirror', async () => {
    const { host, state, view } = mountChat(760, 420);
    const longText = Array.from(
      { length: 90 },
      (_, i) => `M${String(i + 1).padStart(4, '0')}: the quick brown fox jumps over the lazy dog.`
    ).join('\n');

    // Start streaming first 60 lines.
    state.transcript.activeTurn.set(
      assistantTurn(longText.split('\n').slice(0, 60).join('\n')),
      'generating'
    );
    await paint();

    const block = host.querySelector<HTMLElement>('[data-block-id="stream-msg#0"]')!;
    const wideH = block.getBoundingClientRect().height;

    // Resize narrow -> height increases due to wrapping; resize back -> exact original height.
    host.style.width = '300px';
    await paint();
    await paint();
    const narrowH = block.getBoundingClientRect().height;
    expect(narrowH).toBeGreaterThan(wideH * 1.4);

    host.style.width = '760px';
    await paint();
    await paint();
    expect(Math.abs(block.getBoundingClientRect().height - wideH)).toBeLessThanOrEqual(1);

    // Scroll away while streaming -> stays away from bottom.
    const scrollEl = host.querySelector<HTMLElement>('[data-chat-scroll]')!;
    scrollEl.scrollTop = 40;
    await paint();
    state.transcript.activeTurn.set(assistantTurn(longText), 'generating');
    await paint();
    expect(scrollEl.scrollTop).toBeLessThan(150);

    // Return to bottom and commit -> tail does not disappear.
    view.scrollToBottom();
    await paint();
    state.transcript.activeTurn.commit('done');
    await paint();

    const finalBlock = host.querySelector<HTMLElement>('[data-block-id="stream-msg#0"]')!;
    expect(finalBlock.textContent).toContain('M0090: the quick brown fox jumps over the lazy dog.');

    // Screen-reader mirror stays a single normal text node with exact full plain text.
    const srEl = host.querySelector<HTMLElement>(`.${srOnly}`)!;
    expect(srEl.childElementCount).toBe(0);
    expect(srEl.childNodes).toHaveLength(1);
    expect(srEl.firstChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(srEl.textContent).toContain('M0001: the quick brown fox jumps over the lazy dog.');
    expect(srEl.textContent).toContain('M0090: the quick brown fox jumps over the lazy dog.');
    expect(srEl.textContent?.length).toBeGreaterThan(4000);

    // Selection/copy works across the rendered prose block.
    const range = document.createRange();
    range.selectNodeContents(finalBlock);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const selected = sel.toString();
    sel.removeAllRanges();
    expect(selected).toContain('M0001:');
    expect(selected).toContain('M0090:');
  });

  it('keeps a single normal srOnly text node across 1024+ continuous tokens, joined emoji, and combining accents, isolated to assistant messages', async () => {
    const { host, state } = mountChat();

    // Seed a user message and verify its srOnly mirror does NOT receive assistant-only containment.
    state.transcript.history.seed([
      {
        id: 'user-turn',
        seq: 0,
        initiator: 'user',
        items: [{ kind: 'message', id: 'user-msg', seq: 0, role: 'user', text: 'User prompt' }],
      },
    ]);

    const cases = [
      `${'a'.repeat(1021)}XYZb`,
      `${'a'.repeat(1022)}\u{1F469}\u200D\u{1F4BB}coding`,
      `${'a'.repeat(1023)}e\u0301clair`,
    ];

    for (const sample of cases) {
      // Stream prefix first, then append suffix across the 1024 boundary.
      state.transcript.activeTurn.set(assistantTurn(sample.slice(0, 1024)), 'generating');
      await paint();
      state.transcript.activeTurn.set(assistantTurn(sample), 'generating');
      await paint();

      const srEls = Array.from(host.querySelectorAll<HTMLElement>(`.${srOnly}`));
      expect(srEls.length).toBeGreaterThanOrEqual(2);
      const userSr = srEls.find((el) => el.textContent === 'User prompt')!;
      const assistantSr = srEls.find((el) => el.textContent === sample)!;
      expect(getComputedStyle(userSr).contain).toBe('none');
      expect(getComputedStyle(assistantSr).contain).toBe('strict');
      expect(assistantSr.childElementCount).toBe(0);
      expect(assistantSr.childNodes).toHaveLength(1);
      expect(assistantSr.firstChild?.nodeType).toBe(Node.TEXT_NODE);

      // DOM Range selection of the mirror must preserve the exact string with no inserted newlines.
      const range = document.createRange();
      range.selectNodeContents(assistantSr);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      expect(sel.toString()).toBe(sample);
      sel.removeAllRanges();
    }
  });

  it('preserves real link targets, workspace-file clicks, mentions, inline code, and styles on reused lines across streaming appends', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const caches = createChatCaches();
    const frontier = new Map<string, number>();
    const [streaming] = createSignal(true);
    const anim: StreamAnimation = { frontier, streaming, settledCount: () => 0 };

    const openedFiles: Array<{ path: string; line?: number; itemId: string }> = [];
    const clickedMentions: Array<{ id: string; label: string; kind: string; itemId: string }> = [];

    const line0Runs: InlineRun[] = [
      { kind: 'text', text: 'Open ' },
      { kind: 'text', text: 'App.tsx', href: 'file:///repo/App.tsx:42' },
      { kind: 'text', text: ' with ' },
      {
        kind: 'mention',
        label: '@src/App.tsx',
        id: 'file:App.tsx',
        name: 'App.tsx',
        mentionKind: 'file',
      },
      { kind: 'text', text: ' and ' },
      { kind: 'code', text: 'run()' },
      { kind: 'text', text: ' ' },
      { kind: 'text', text: 'important', bold: true, italic: true },
    ];
    const line0Layout = {
      top: 0,
      left: 0,
      fragments: line0Runs.map((r, ri) => ({
        text: r.kind === 'mention' ? r.name! : r.kind === 'break' ? '' : r.text,
        x: ri * 50,
        runIndex: ri,
      })),
    };

    const makeFrame = (extraLines: string[]): { block: ProseLaidOut; runs: InlineRun[] } => {
      // Fresh array and fresh run clones on every streaming frame, matching parser output.
      const runs: InlineRun[] = line0Runs.map((r) => ({ ...r }));
      const lines = [line0Layout];
      for (let i = 0; i < extraLines.length; i++) {
        runs.push({ kind: 'break' }, { kind: 'text', text: extraLines[i] });
        lines.push({
          top: (i + 1) * 20,
          left: 0,
          fragments: [{ text: extraLines[i], x: 0, runIndex: runs.length - 1 }],
        });
      }
      return {
        runs,
        block: {
          kind: 'prose',
          id: 'p#links',
          top: 0,
          height: lines.length * 20,
          contentWidth: 600,
          lineHeight: 20,
          lines,
        },
      };
    };

    const [current, setCurrent] = createSignal(makeFrame(['tail 1']));
    const dispose = render(
      () => (
        <ThemeContext.Provider value={() => DEFAULT_THEME}>
          <CachesContext.Provider value={caches}>
            <CommandsContext.Provider
              value={() => ({
                classifyLink: (href) =>
                  href.startsWith('file://')
                    ? { kind: 'workspace-file', path: '/repo/App.tsx', line: 42 }
                    : { kind: 'external' },
                onOpenFile: (req) => {
                  openedFiles.push({ path: req.path, line: req.line, itemId: req.itemId });
                },
                onClickMention: (req) => {
                  clickedMentions.push({
                    id: req.id,
                    label: req.label,
                    kind: req.kind,
                    itemId: req.itemId,
                  });
                },
              })}
            >
              <StreamContext.Provider value={anim}>
                <Prose block={current().block} runs={current().runs} variant="body" />
              </StreamContext.Provider>
            </CommandsContext.Provider>
          </CachesContext.Provider>
        </ThemeContext.Provider>
      ),
      host
    );
    cleanups.push(() => {
      dispose();
      host.remove();
    });

    const blockEl = host.querySelector<HTMLElement>('[data-block-id="p#links"]')!;
    // Second frame settles line 0 to plain reused DOM; third frame appends more lines.
    setCurrent(makeFrame(['tail 1', 'tail 2']));
    const line0Before = blockEl.querySelectorAll<HTMLElement>(':scope > div')[0];
    setCurrent(makeFrame(['tail 1', 'tail 2', 'tail 3', 'tail 4']));
    const line0After = blockEl.querySelectorAll<HTMLElement>(':scope > div')[0];
    expect(line0After).toBe(line0Before);

    const link = line0After.querySelector<HTMLAnchorElement>('a')!;
    expect(link.getAttribute('href')).toBe('file:///repo/App.tsx:42');
    link.click();
    expect(openedFiles).toEqual([{ path: '/repo/App.tsx', line: 42, itemId: 'p#links' }]);

    const mentionSpan = Array.from(line0After.querySelectorAll<HTMLElement>(':scope > span')).find(
      (el) => el.textContent === 'App.tsx'
    )!;
    mentionSpan.click();
    expect(clickedMentions).toEqual([
      { id: 'file:App.tsx', label: '@src/App.tsx', kind: 'file', itemId: 'p#links' },
    ]);
    expect(line0After.textContent).toContain('run()');
    expect(line0After.textContent).toContain('important');
  });
});
