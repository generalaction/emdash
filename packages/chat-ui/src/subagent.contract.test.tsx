import { afterEach, describe, expect, it } from 'vitest';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import type { AcpPermissionRequest, ToolNode, TranscriptTurn } from '@/model';
import { createChatState } from '@/state/chat-state';
import { textShimmer } from '@styles/effects.css';

const paint = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  );

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function mount(turns: TranscriptTurn[], permissions: AcpPermissionRequest[] = []) {
  const context = createChatContext();
  const state = createChatState(context, { uri: 'subagents' });
  state.session.setPermissions(permissions);
  state.transcript.history.seed(turns);
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:500px;';
  document.body.append(host);
  const view = createChatView({ context, state, parent: host, pinUserMessages: true });
  cleanups.push(() => {
    view.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  });
  return { host };
}

describe('spawn-subagent-tool-call stopped rendering', () => {
  it('renders Stopped with a neutral dot distinct from Failed', async () => {
    const { host } = mount([
      {
        id: 't0',
        seq: 0,
        initiator: 'user',
        items: [
          {
            kind: 'spawn-subagent-tool-call',
            id: 't0:tool:stopped',
            seq: 0,
            toolCallId: 'stopped',
            title: 'Cancelled launch',
            name: 'Cancelled launch',
            status: 'error',
            outcome: 'cancelled',
          },
          {
            kind: 'spawn-subagent-tool-call',
            id: 't0:tool:failed',
            seq: 1,
            toolCallId: 'failed',
            title: 'Errored launch',
            name: 'Errored launch',
            status: 'error',
          },
        ],
      },
    ]);
    await paint();

    const stoppedIndicator = host.querySelector('[aria-label="Stopped"]');
    const failedIndicator = host.querySelector('[aria-label="Failed"]');
    expect(stoppedIndicator).not.toBeNull();
    expect(failedIndicator).not.toBeNull();
    expect(host.textContent).toContain('Stopped');
    expect(host.textContent).toContain('Failed');

    const stoppedDot = stoppedIndicator!.querySelector('span[title="Stopped"]');
    const failedDot = failedIndicator!.querySelector('span[title="Failed"]');
    expect(stoppedDot).not.toBeNull();
    expect(failedDot).not.toBeNull();
    expect(getComputedStyle(stoppedDot!).backgroundColor).not.toBe(
      getComputedStyle(failedDot!).backgroundColor
    );
  });
});

describe('standalone subagent permission', () => {
  const launch: Extract<ToolNode, { kind: 'spawn-subagent-tool-call' }> = {
    kind: 'spawn-subagent-tool-call',
    id: 't0:tool:launch',
    seq: 0,
    toolCallId: 'launch',
    title: 'Explore',
    name: 'Explore',
    status: 'running',
  };
  const turns: TranscriptTurn[] = [{ id: 't0', seq: 0, initiator: 'user', items: [launch] }];

  it('standalone subagent shows awaiting permission', async () => {
    const { host } = mount(turns, [
      {
        requestId: 'request',
        toolCall: launch,
        options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
      },
    ]);
    await paint();
    expect(host.querySelector('[aria-label="awaiting permission"]')).not.toBeNull();
    expect(host.querySelector('[title="Explore"]')?.classList.contains(textShimmer)).toBe(false);
  });

  it('shimmers without the permission icon while running', async () => {
    const { host } = mount(turns);
    await paint();
    expect(host.querySelector('[aria-label="awaiting permission"]')).toBeNull();
    expect(host.querySelector('[title="Explore"]')?.classList.contains(textShimmer)).toBe(true);
  });
});
