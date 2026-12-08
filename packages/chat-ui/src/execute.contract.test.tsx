import { afterEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import type { ToolNode, TranscriptTurn } from '@/model';
import { createChatState } from '@/state/chat-state';

const nextPaint = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function mountExecute() {
  const context = createChatContext();
  const state = createChatState(context);
  const item: Extract<ToolNode, { kind: 'execute-tool-call' }> = {
    kind: 'execute-tool-call',
    id: 'execute-1',
    seq: 0,
    toolCallId: 'tool-execute-1',
    title: 'git status',
    inputSummary: 'Show working tree status',
    command: 'git status',
    outputText: 'On branch main\nnothing to commit, working tree clean',
    status: 'done',
  };
  const turn: TranscriptTurn = {
    id: 'turn-1',
    seq: 0,
    initiator: 'agent',
    items: [item],
  };
  state.transcript.history.seed([turn]);

  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:300px;';
  document.body.appendChild(host);
  const view = createChatView({ context, state, parent: host });

  cleanups.push(() => {
    view.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  });

  await nextPaint();
  const trigger = host.querySelector<HTMLButtonElement>('button[data-collapse-id="execute-1"]');
  if (!trigger) throw new Error('Execute collapse trigger did not render');
  const card = trigger.parentElement;
  if (!(card instanceof HTMLElement)) throw new Error('Execute card did not render');
  return { host, trigger, card };
}

describe('execute row collapse contract', () => {
  it('renders a compact card and expands it with a pointer', async () => {
    const { host, trigger, card } = await mountExecute();

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(getComputedStyle(trigger).borderBottomWidth).toBe('0px');
    expect(card.offsetHeight).toBe(34);
    expect(trigger.offsetHeight).toBe(32);
    expect(trigger.offsetWidth).toBe(card.clientWidth);
    expect(host.textContent).not.toContain('$ git status');

    await userEvent.click(trigger);
    await nextPaint();

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(getComputedStyle(trigger).borderBottomWidth).toBe('1px');
    expect(host.textContent).toContain('$ git status');
    expect(card.offsetHeight).toBeGreaterThan(34);
  });

  it('exposes a native button that expands from the keyboard', async () => {
    const { host, trigger } = await mountExecute();

    await userEvent.tab();
    expect(document.activeElement).toBe(trigger);
    const collapsedStyle = getComputedStyle(trigger);
    expect(collapsedStyle.boxShadow).not.toBe('none');
    expect(collapsedStyle.borderTopLeftRadius).not.toBe('0px');
    expect(collapsedStyle.borderTopRightRadius).not.toBe('0px');
    expect(collapsedStyle.borderBottomLeftRadius).not.toBe('0px');
    await userEvent.keyboard('{Enter}');
    await nextPaint();

    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('$ git status');
    const expandedStyle = getComputedStyle(trigger);
    expect(expandedStyle.borderTopLeftRadius).not.toBe('0px');
    expect(expandedStyle.borderTopRightRadius).not.toBe('0px');
    expect(expandedStyle.borderBottomLeftRadius).toBe('0px');
  });

  it('reserves the wrapped command and live output height inside a capped activity group', async () => {
    const context = createChatContext();
    const state = createChatState(context);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:440px;height:720px;';
    document.body.appendChild(host);
    const view = createChatView({ context, state, parent: host, compactActivity: true });
    cleanups.push(() => {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    });

    const label = `printf '%s\\n' '${'quoted argument '.repeat(10)}${'x'.repeat(80)}'`;
    const command = `${label}\nprintf '%s' 'second line'`;
    const items: TranscriptTurn['items'] = [
      {
        kind: 'execute-tool-call',
        id: 'command',
        seq: 0,
        toolCallId: 'call',
        title: command,
        command,
        status: 'running',
        terminalId: 'terminal',
        outputText: 'captured output',
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        kind: 'read-tool-call' as const,
        id: `read-${i}`,
        seq: i + 1,
        toolCallId: `read-${i}`,
        status: 'done' as const,
        title: `Read file ${i}`,
      })),
      { kind: 'message', id: 'reply', seq: 11, role: 'assistant', text: 'Next transcript row' },
    ];
    state.transcript.activeTurn.set(
      { id: 'turn', seq: 0, initiator: 'agent', items },
      'generating'
    );

    await expect.poll(() => host.querySelector('[data-activity-group="work"]')).not.toBeNull();
    const group = host.querySelector<HTMLElement>('[data-activity-group="work"]')!;
    group.querySelector<HTMLElement>('[data-collapse-id]')!.click();
    await nextPaint();

    const details = group.querySelector<HTMLElement>('[data-activity-details]')!;
    expect(details.clientHeight).toBe(320);
    expect(details.scrollHeight).toBeGreaterThan(details.clientHeight);

    const trigger = details.querySelector<HTMLElement>('[data-collapse-id="command"]')!;
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const output = details.querySelector<HTMLElement>('[aria-label="Command output"]')!;
    const commandText = output.previousElementSibling as HTMLElement;
    await expect.poll(() => output.textContent).toBe('captured output');
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger.textContent).toContain(label);
    expect(commandText.textContent).toBe(`$ ${command.replace('\n', '\n  ')}`);
    const lineH = Number.parseFloat(getComputedStyle(commandText).lineHeight);
    expect(commandText.clientHeight).toBeGreaterThan(2 * lineH);
    expect(commandText.scrollWidth).toBe(commandText.clientWidth);
    expect(output.clientHeight).toBe(lineH);
    expect(details.clientHeight).toBe(320 + commandText.clientHeight + 2 * lineH);

    const lines = Array.from({ length: 30 }, (_, i) => `live output ${i}`);
    lines[0] += 'x'.repeat(100);
    state.session.setTerminalOutput('terminal', { lines, version: 1, truncated: true });
    await expect.poll(() => output.textContent).toContain('live output 29');
    expect(output.textContent).toContain('earlier output truncated');
    expect(output.offsetHeight).toBe(20 * lineH + 8);
    expect(output.scrollHeight).toBeGreaterThan(output.clientHeight);
    expect(output.scrollWidth).toBeGreaterThan(output.clientWidth);
    expect(output.tabIndex).toBe(0);
    const detailH = () => 320 + commandText.clientHeight + lineH + output.offsetHeight;
    expect(details.clientHeight).toBe(detailH());

    // Scrolling output leaves the containing activity list in place.
    output.focus({ preventScroll: true });
    await userEvent.keyboard('{End}');
    await expect.poll(() => output.scrollTop).toBeGreaterThan(0);
    expect(details.scrollTop).toBe(0);

    lines.push('one more line');
    state.session.setTerminalOutput('terminal', { lines, version: 2, truncated: true });
    await expect.poll(() => output.textContent).toContain('one more line');
    expect(output.scrollTop).toBeGreaterThan(0);
    expect(document.activeElement).toBe(output);

    const beforeResize = commandText.clientHeight;
    host.style.width = '310px';
    await expect.poll(() => commandText.clientHeight).toBeGreaterThan(beforeResize);
    await expect.poll(() => details.clientHeight).toBe(detailH());

    const followingRow = [...host.querySelectorAll<HTMLElement>('[data-index]')].find((row) =>
      row.textContent?.includes('Next transcript row')
    )!;
    await expect
      .poll(() => followingRow.getBoundingClientRect().top)
      .toBeGreaterThanOrEqual(group.getBoundingClientRect().bottom - 1);
    trigger.focus({ preventScroll: true });
    await userEvent.keyboard(' ');
    await expect.poll(() => details.clientHeight).toBe(320);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(details.querySelector('[aria-label="Command output"]')).toBeNull();
  });
});
