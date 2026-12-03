/**
 * The cell tells queued prompts that reached the agent from those that did not (issue #3614):
 * a prompt is handed over only while the connection's signal is not aborted.
 */
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import { FakeAcpAgent } from '#runtimes/acp/node/acp-test-support';
import { SessionCell } from './cell';

// What SessionManager passes for a prompt the user sent (queued ones have none).
const userPrompt = () => ({
  id: crypto.randomUUID(),
  onAccepted: () => {},
  resolvedAttachments: [],
});

function workingCell() {
  const agent = new FakeAcpAgent();
  let fail!: (error: Error) => void;
  agent.prompt = vi.fn().mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      fail = reject;
    })
  );
  const cell = new SessionCell({
    conversationId: 'conv-1',
    providerId: 'claude',
    acpSessionId: 'session-1',
    agent,
    resolveAttachment: vi.fn().mockResolvedValue({ data: '', mimeType: 'image/png' }),
    logger: noopLogger,
  });
  cell.applySessionReady();
  return { cell, agent, fail: (error: Error) => fail(error) };
}

describe('SessionCell unsent prompts', () => {
  it('does not hand a dequeued prompt to a closed connection, and keeps queue order', async () => {
    const { cell, agent, fail } = workingCell();
    const first = cell.prompt({ text: 'first' }, userPrompt());
    await cell.prompt({ text: 'P1' });
    await cell.prompt({ text: 'P2' });

    agent.closeConnection();
    fail(new Error('ACP connection closed'));
    await first;

    expect(agent.prompt).toHaveBeenCalledTimes(1); // only the prompt that was in flight
    expect(cell.takeUnsentPrompts(() => {}).map((prompt) => prompt.text)).toEqual(['P1', 'P2']);
    expect(cell.takeUnsentPrompts(() => {})).toEqual([]);
    expect(cell.sessionState.queuedPrompts).toEqual([]);
    cell.dispose();
  });

  it('taking them first means ending the turn afterwards sends nothing', async () => {
    const { cell, agent } = workingCell();
    let finish!: (value: { stopReason: 'cancelled' }) => void;
    agent.prompt = vi.fn().mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const first = cell.prompt({ text: 'first' }, userPrompt());
    await cell.prompt({ text: 'P1' });
    expect(cell.takeUnsentPrompts(() => {}).map((prompt) => prompt.text)).toEqual(['P1']);
    finish({ stopReason: 'cancelled' }); // teardown cancels the running turn
    await first;
    expect(agent.prompt).toHaveBeenCalledTimes(1);
    cell.dispose();
  });
});

describe('SessionCell unsent prompts on a healthy connection', () => {
  it('a queued prompt whose attachment fails to resolve is not kept as unsent', async () => {
    const { cell, agent } = workingCell();
    let finish!: (value: { stopReason: 'end_turn' }) => void;
    agent.prompt = vi.fn().mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const failing = new SessionCell({
      conversationId: 'conv-2',
      providerId: 'claude',
      acpSessionId: 'session-1',
      agent,
      resolveAttachment: vi.fn().mockRejectedValue(new Error('attachment deleted')),
      logger: noopLogger,
    });
    failing.applySessionReady();
    const first = failing.prompt({ text: 'first' }, userPrompt());
    await failing.prompt({
      text: 'with image',
      attachments: [{ type: 'attachment', id: 'gone', mimeType: 'image/png' }],
    });
    finish({ stopReason: 'end_turn' });
    await first;
    await vi.waitFor(() => expect(failing.sessionState.lastTurnErrored).toBe(true));
    expect(failing.takeUnsentPrompts(() => {})).toEqual([]);
    failing.dispose();
    cell.dispose();
  });
});

describe('SessionCell unsent prompts taken twice', () => {
  it('a prompt found unsent after two takes goes to the first taker (a stop can run twice)', async () => {
    const { cell, agent, fail } = workingCell();
    let failHanded!: (error: Error) => void;
    vi.mocked(agent.prompt).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failHanded = reject;
      })
    );
    const first = cell.prompt({ text: 'first' }, userPrompt());
    await cell.prompt({ text: 'P1' });
    fail(new Error('the first turn ended badly')); // the connection is still open
    await first;
    await vi.waitFor(() => expect(agent.prompt).toHaveBeenCalledTimes(2)); // P1 handed
    const firstTaker = vi.fn();
    const secondTaker = vi.fn();
    expect(cell.takeUnsentPrompts(firstTaker)).toEqual([]);
    expect(cell.takeUnsentPrompts(secondTaker)).toEqual([]);
    agent.closeConnection();
    failHanded(new Error('ACP connection closed'));
    await vi.waitFor(() => expect(firstTaker).toHaveBeenCalledOnce());
    expect(firstTaker.mock.calls[0]![0].map((prompt: { text: string }) => prompt.text)).toEqual([
      'P1',
    ]);
    expect(secondTaker).not.toHaveBeenCalled();
    cell.dispose();
  });
});
