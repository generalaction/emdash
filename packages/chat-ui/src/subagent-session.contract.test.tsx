import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import type { ChatCommands } from '@/commands';
import type { TranscriptTurn } from '@/model';
import { createChatState } from '@/state/chat-state';

const paint = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  );
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function turn(): TranscriptTurn {
  return {
    id: 'turn',
    seq: 0,
    initiator: 'user',
    items: [
      { kind: 'message', id: 'prompt', seq: 0, role: 'user', text: 'Delegate the reading' },
      {
        kind: 'subagent-session',
        id: 'turn:subagent:child-1',
        seq: 1,
        sessionId: 'child-1',
        title: 'Read ACP subagent docs',
        description: 'Explore',
        state: 'idle',
        outcome: 'completed',
        startedAt: 1_000,
        endedAt: 19_000,
      },
    ],
  };
}

function mount(commands: ChatCommands) {
  const context = createChatContext();
  const state = createChatState(context, { uri: 'subagents' });
  state.transcript.history.seed([turn()]);
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:500px;';
  document.body.append(host);
  const view = createChatView({ context, state, parent: host, commands });
  cleanups.push(() => {
    view.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  });
  return host;
}

describe('subagent rows', () => {
  it('shows the subagent and opens it on click', async () => {
    const onOpenSubagent = vi.fn();
    const host = mount({ onOpenSubagent, subagentIcon: () => undefined });
    await paint();

    const row = host.querySelector<HTMLButtonElement>('[data-subagent-session="child-1"]');
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain('Read ACP subagent docs');
    expect(row!.textContent).toContain('Explore');
    expect(row!.textContent).toContain('Completed');
    expect(row!.textContent).toContain('18s');
    expect(row!.getBoundingClientRect().height).toBeGreaterThan(0);

    row!.click();
    expect(onOpenSubagent).toHaveBeenCalledWith({
      sessionId: 'child-1',
      title: 'Read ACP subagent docs',
      itemId: 'turn:subagent:child-1',
    });
  });

  it('shows no run time for a subagent that came from a replay', async () => {
    const context = createChatContext();
    const state = createChatState(context, { uri: 'replayed-subagent' });
    const replayed = turn();
    const row = replayed.items[1];
    if (row?.kind !== 'subagent-session') throw new Error('Missing subagent row');
    replayed.items[1] = { ...row, startedAt: 5, endedAt: 5, replayed: true };
    state.transcript.history.seed([replayed]);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:500px;';
    document.body.append(host);
    const view = createChatView({ context, state, parent: host });
    cleanups.push(() => {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    });
    await paint();

    const text = host.querySelector('[data-subagent-session="child-1"]')?.textContent ?? '';
    expect(text).toContain('Completed');
    expect(text).not.toMatch(/\d+s/);
  });
});
