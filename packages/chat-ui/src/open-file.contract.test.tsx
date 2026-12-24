import { DEFAULT_THEME } from '@core/theme';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import type { ChatCommands, ChatItem, MentionProvider, TranscriptTurn } from '@/index';
import { createChatState } from '@/state/chat-state';

const nextPaint = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function mount(items: ChatItem[], commands: ChatCommands, mentionProvider?: MentionProvider) {
  const context = createChatContext({ theme: DEFAULT_THEME, mentionProvider });
  const state = createChatState(context);
  const turn: TranscriptTurn = {
    id: 'turn-1',
    seq: 0,
    initiator: 'agent',
    items: items.map((item, seq) => ({ ...item, seq })) as TranscriptTurn['items'],
  };
  state.transcript.history.seed([turn]);

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:700px;';
  document.body.appendChild(host);
  const view = createChatView({ context, state, parent: host, commands });

  cleanups.push(() => {
    view.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  });
  return host;
}

/** Observe whether chat-ui cancelled navigation, then cancel it before the browser acts. */
function dispatchLinkClick(target: HTMLElement): boolean {
  let preventedByChatUi = false;
  const safetyNet = (event: MouseEvent) => {
    preventedByChatUi = event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener('click', safetyNet, { once: true });
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  return preventedByChatUi;
}

function clickableRowForPath(host: HTMLElement, path: string): HTMLElement {
  const label = host.querySelector(`[title="${path}"]`);
  const row = label?.closest('[role="button"]') as HTMLElement | null;
  if (!row) throw new Error(`No clickable row found for ${path}`);
  return row;
}

describe('open-file command contract', () => {
  it('intercepts workspace prose links while retaining browser behavior for external links', async () => {
    const onOpenFile = vi.fn();
    const host = mount(
      [
        {
          kind: 'message',
          id: 'message-1',
          role: 'assistant',
          text: '[workspace](src/prose.ts) and [external](https://example.com/docs)',
        },
      ],
      {
        classifyLink: (href) =>
          href === 'src/prose.ts' ? { kind: 'workspace-file', path: href } : { kind: 'external' },
        onOpenFile,
      }
    );
    await nextPaint();

    const workspaceLink = host.querySelector('a[href="src/prose.ts"]') as HTMLElement | null;
    const externalLink = host.querySelector(
      'a[href="https://example.com/docs"]'
    ) as HTMLElement | null;
    expect(workspaceLink).not.toBeNull();
    expect(externalLink).not.toBeNull();

    expect(dispatchLinkClick(workspaceLink!)).toBe(true);
    expect(onOpenFile).toHaveBeenCalledWith({
      path: 'src/prose.ts',
      itemId: 'message-1#0',
      source: 'prose-link',
    });

    expect(dispatchLinkClick(externalLink!)).toBe(false);
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });

  it('passes a classified prose link line to the file opener', async () => {
    const onOpenFile = vi.fn();
    const host = mount(
      [
        {
          kind: 'message',
          id: 'message-1',
          role: 'assistant',
          text: '[source](src/app.ts:42)',
        },
      ],
      {
        classifyLink: () => ({ kind: 'workspace-file', path: 'src/app.ts', line: 42 }),
        onOpenFile,
      }
    );
    await nextPaint();

    const link = host.querySelector('a[href="src/app.ts:42"]') as HTMLElement | null;
    expect(link).not.toBeNull();
    expect(dispatchLinkClick(link!)).toBe(true);
    expect(onOpenFile).toHaveBeenCalledWith({
      path: 'src/app.ts',
      line: 42,
      itemId: 'message-1#0',
      source: 'prose-link',
    });
  });

  it('opens the target of a link whose label is inline code', async () => {
    const onOpenFile = vi.fn();
    const host = mount(
      [
        {
          kind: 'message',
          id: 'message-1',
          role: 'assistant',
          text: 'See [`src/app.ts`](src/app.ts) and [`docs`](https://example.com/docs), not `plain`.',
        },
      ],
      {
        classifyLink: (href) =>
          href === 'src/app.ts' ? { kind: 'workspace-file', path: href } : { kind: 'external' },
        onOpenFile,
      }
    );
    await nextPaint();

    const links = [...host.querySelectorAll<HTMLElement>('a[href]')];
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['src/app.ts', 'src/app.ts'],
      ['docs', 'https://example.com/docs'],
    ]);

    expect(dispatchLinkClick(links[0])).toBe(true);
    expect(onOpenFile).toHaveBeenCalledWith({
      path: 'src/app.ts',
      itemId: 'message-1#0',
      source: 'prose-link',
    });
    expect(dispatchLinkClick(links[1])).toBe(false);
  });

  it('routes diff, file-operation, and resource file rows through onOpenFile', async () => {
    const onOpenFile = vi.fn();
    const host = mount(
      [
        {
          kind: 'diff',
          id: 'edit-1:src/diff.ts',
          path: 'src/diff.ts',
          oldText: 'before',
          newText: 'after',
          status: 'done',
        },
        {
          kind: 'file-op',
          id: 'file-op-1',
          op: 'read',
          status: 'done',
          ops: [{ path: 'src/file-op.ts', line: 17 }],
        },
        {
          kind: 'resource-link',
          id: 'resource-1',
          uri: 'src/resource.ts',
          name: 'resource.ts',
          target: { kind: 'workspace-file', path: 'src/resource.ts' },
          status: 'done',
        },
      ],
      { onOpenFile }
    );
    await nextPaint();

    clickableRowForPath(host, 'src/diff.ts').click();
    clickableRowForPath(host, 'src/file-op.ts').click();
    const resourceRow = Array.from(host.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (element) => element.textContent?.includes('src/resource.ts')
    );
    expect(resourceRow).toBeDefined();
    resourceRow!.click();

    expect(onOpenFile.mock.calls.map(([arg]) => arg)).toEqual([
      { path: 'src/diff.ts', itemId: 'edit-1:src/diff.ts', source: 'diff' },
      { path: 'src/file-op.ts', line: 17, itemId: 'file-op-1', source: 'file-op' },
      { path: 'src/resource.ts', itemId: 'resource-1', source: 'resource-link' },
    ]);
  });

  it('opens a read tool from its structured location instead of its quoted title', async () => {
    const onOpenFile = vi.fn();
    const host = mount(
      [
        {
          kind: 'read-tool-call',
          id: 'read-1',
          seq: 0,
          toolCallId: 'call-1',
          title: "Read file '/workspace/AGENTS.md'",
          status: 'done',
          locations: [{ path: '/workspace/AGENTS.md', line: 12 }],
        },
      ],
      { onOpenFile }
    );
    await nextPaint();

    clickableRowForPath(host, '/workspace/AGENTS.md').click();

    expect(onOpenFile).toHaveBeenCalledWith({
      path: '/workspace/AGENTS.md',
      line: 12,
      itemId: 'read-1',
      source: 'file-op',
    });
  });

  it('renders a read tool without locations as a non-clickable status row', async () => {
    const onOpenFile = vi.fn();
    const host = mount(
      [
        {
          kind: 'read-tool-call',
          id: 'read-1',
          seq: 0,
          toolCallId: 'call-1',
          title: 'Read File',
          status: 'done',
          locations: [],
        },
      ],
      { onOpenFile }
    );
    await nextPaint();

    expect(host.textContent).toContain('Read File');
    expect(host.querySelector('[role="button"]')).toBeNull();
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it('distinguishes two identical file chips by their written spelling', async () => {
    const id = String.raw`src/a\plain.ts`;
    const text = String.raw`@[a\\plain.ts](<src/a\\plain.ts>) @[alias](<src/a\\plain.ts>)`;
    const onClickMention = vi.fn();
    const host = mount(
      [{ kind: 'message', id: 'm', role: 'user', text }],
      { onClickMention },
      { resolve: () => ({ id, label: id, name: 'override', kind: 'file' }) }
    );
    await nextPaint();

    for (const index of [0, 1]) {
      const chips = Array.from(host.querySelectorAll('span')).filter(
        (el) => el.textContent === 'override' && el.style.cursor === 'pointer'
      );
      expect(chips).toHaveLength(2);
      chips[index].click();
    }
    const arg = { id, label: 'override', kind: 'file', itemId: 'm#0', source: 'prose-mention' };
    expect(onClickMention.mock.calls).toStrictEqual([[{ ...arg, literalBackslash: true }], [arg]]);
  });

  it('routes file mentions through onClickMention', async () => {
    const onClickMention = vi.fn();
    const mentionProvider: MentionProvider = {
      resolve: (token) => ({ id: token, label: token, name: 'mention.ts', kind: 'file' }),
    };
    const host = mount(
      [{ kind: 'message', id: 'message-1', role: 'assistant', text: 'Open @src/mention.ts' }],
      { onClickMention },
      mentionProvider
    );
    await nextPaint();

    const mention = Array.from(host.querySelectorAll<HTMLElement>('span')).find(
      (element) => element.textContent === 'mention.ts' && element.style.cursor === 'pointer'
    );
    expect(mention).toBeDefined();
    mention!.click();

    expect(onClickMention).toHaveBeenCalledWith({
      id: 'src/mention.ts',
      label: 'mention.ts',
      kind: 'file',
      itemId: 'message-1#0',
      source: 'prose-mention',
    });
  });
});
