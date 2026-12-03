/**
 * Queued prompts are sent in the order they were queued, and Stop during the agent's own
 * (unprompted) turn closes that turn and lets the queue continue (issue #3614, CE-Q1 and CE-Q2).
 */
import { noopLogger } from '@emdash/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeAcpAgent } from '#runtimes/acp/node/acp-test-support';
import { SessionCell } from './cell';

type Finish = (value: { stopReason: 'end_turn' | 'cancelled' }) => void;

function readyCell() {
  const agent = new FakeAcpAgent();
  const turns: Finish[] = [];
  agent.prompt = vi.fn().mockImplementation(
    () =>
      new Promise((resolve) => {
        turns.push(resolve);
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
  return { cell, agent, turns };
}

const unprompted = {
  kind: 'message',
  role: 'assistant',
  messageId: null,
  text: 'The background task finished; here is what it printed.',
} as const;

const backgroundAgent = {
  kind: 'subagent',
  toolCallId: 'tool-1',
  agentId: 'agent-1',
  title: 'Background agent',
  status: 'in_progress',
  parentToolCallId: null,
  background: true,
} as const;

function sentTexts(agent: FakeAcpAgent): string[] {
  return vi
    .mocked(agent.prompt)
    .mock.calls.map(([request]) =>
      request.prompt
        .map((block: { type: string; text?: string }) =>
          block.type === 'text' ? (block.text ?? '') : ''
        )
        .join('')
    );
}

function queuedTexts(cell: SessionCell): string[] {
  return cell.sessionState.queuedPrompts.map((prompt) => prompt.text);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('queued prompts keep their order', () => {
  it('a background agent finishing while the agent speaks on its own does not reorder the queue', async () => {
    const { cell, agent, turns } = readyCell();
    cell.push(backgroundAgent);
    await cell.prompt({ text: 'P1' });
    await cell.prompt({ text: 'P2' });
    expect(queuedTexts(cell)).toEqual(['P1', 'P2']);

    cell.push(unprompted);
    cell.push({ kind: 'subagent_update', agentId: 'agent-1', status: 'completed' });
    expect(queuedTexts(cell)).toEqual(['P1', 'P2']);
    expect(sentTexts(agent)).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000); // the agent's own turn quiesces
    expect(sentTexts(agent)).toEqual(['P1']);
    turns[0]!({ stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTexts(agent)).toEqual(['P1', 'P2']);
    cell.dispose();
  });
});

describe('Stop while the agent speaks on its own', () => {
  it('closes the agent turn once and sends the queued prompts in order', async () => {
    const { cell, agent, turns } = readyCell();
    cell.push(unprompted);
    await cell.prompt({ text: 'P1' });
    await cell.prompt({ text: 'P2' });
    expect(queuedTexts(cell)).toEqual(['P1', 'P2']);

    await cell.cancel();
    expect(agent.cancel).toHaveBeenCalledTimes(1);
    const agentTurns = () => cell.history().committed.filter((turn) => turn.initiator === 'agent');
    expect(agentTurns()).toHaveLength(1);
    expect(agentTurns()[0]!.outcome).toEqual({ kind: 'cancelled', reason: 'cancelled' });
    expect(sentTexts(agent)).toEqual(['P1']);
    expect(queuedTexts(cell)).toEqual(['P2']);

    await vi.advanceTimersByTimeAsync(10_000); // the quiesce timer must not settle anything now
    expect(agentTurns()).toHaveLength(1);
    expect(cell.history().active?.initiator).toBe('user');

    turns[0]!({ stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTexts(agent)).toEqual(['P1', 'P2']);
    turns[1]!({ stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(0);

    const state = cell.sessionState;
    expect(state.lifecycle).toBe('ready');
    expect(state.isGenerating).toBe(false);
    expect(state.queuedPrompts).toEqual([]);
    expect(cell.history().active).toBeNull();
    cell.dispose();
  });

  it('with a background agent running, Stop settles it and the queue continues', async () => {
    const { cell, agent } = readyCell();
    cell.push(backgroundAgent);
    cell.push(unprompted);
    await cell.prompt({ text: 'P1' });

    await cell.cancel();
    expect(cell.sessionState.backgroundAgentCount).toBe(0);
    expect(sentTexts(agent)).toEqual(['P1']);
    expect(queuedTexts(cell)).toEqual([]);
    cell.dispose();
  });
});
