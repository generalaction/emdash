/**
 * Issue #3614, the case left open after #3616/#3628/#3699: prompts the agent exited without
 * getting came back into the message box, but the runtime held them only in memory. Quitting
 * Emdash, or restarting its runtime, before a window with that chat open had taken them back lost
 * them with no sign. They are written with the conversation's intent now, so a restart publishes
 * them as returned prompts again.
 *
 * What stays as it was: a prompt still queued while the agent runs is not written. Teardown sends
 * that queue into the session, so persisting it could hand the user back a message the agent did
 * receive.
 */
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import {
  createMemorySessionIntentStore,
  type SessionIntentStore,
} from '#services/session-intents/api';
import { AcpRuntime } from './runtime';

const CONVERSATION = 'conv-persisted';

const input = () => makeStartInput({ conversationId: CONVERSATION });

function persisted(intents: SessionIntentStore) {
  const snapshots = intents as SessionIntentStore & {
    snapshot(): { conversationId: string; status: string; payload: unknown }[];
  };
  return snapshots.snapshot().find((intent) => intent.conversationId === CONVERSATION);
}

/** The prompts written with the intent: handed back in memory, not taken by the composer yet. */
function persistedTexts(intents: SessionIntentStore): string[] {
  const payload = persisted(intents)?.payload as { heldPrompts?: { text: string }[] } | undefined;
  return payload?.heldPrompts?.map((prompt) => prompt.text) ?? [];
}

const state = (rt: AcpRuntime) => peek(rt.sessionLiveModels(CONVERSATION)!.states.state);
const returnedTexts = (rt: AcpRuntime) =>
  state(rt)?.returnedPrompts?.map((prompt) => prompt.text) ?? [];

/** An agent turn in flight, with two prompts queued behind it. */
async function workingWithTwoQueued(intents: SessionIntentStore) {
  const h = makeAcpHarness({ intents, lifecycle: { activationDrainTimeoutMs: 1000 } });
  const turn = deferred<{ stopReason: 'end_turn' }>();
  h.agent.prompt.mockImplementationOnce(async () => turn.promise);
  const rt = new AcpRuntime(h.deps);
  await rt.startSession(input(), 'resume');
  const first = rt.sendPrompt(CONVERSATION, { text: 'first' });
  await vi.waitFor(() => expect(h.agent.prompt).toHaveBeenCalledTimes(1));
  for (const text of ['queued one', 'queued two']) {
    expect(await rt.sendPrompt(CONVERSATION, { text })).toMatchObject({ data: { queued: true } });
  }
  const kill = async () => {
    h.agent.closeConnection();
    turn.reject(new Error('ACP connection closed'));
    await first;
    h.lastChild.emitExit(1);
    await vi.waitFor(() => expect(returnedTexts(rt)).toHaveLength(2));
  };
  return { h, rt, turn, first, kill };
}

/** Emdash quits (or its chat runtime restarts) and the chat is opened again in the next run. */
async function restart(intents: SessionIntentStore) {
  const h = makeAcpHarness({ intents });
  const rt = new AcpRuntime(h.deps);
  await rt.reconcile();
  expect(await rt.attachSession(input())).toMatchObject({ success: true });
  return { h, rt };
}

describe('prompts the agent exited without getting survive a restart', () => {
  it('are written with the intent when the agent exits', async () => {
    const intents = createMemorySessionIntentStore();
    const { rt, kill } = await workingWithTwoQueued(intents);
    try {
      expect(persistedTexts(intents)).toEqual([]);
      await kill();
      await vi.waitFor(() => expect(persistedTexts(intents)).toEqual(['queued one', 'queued two']));
      // Written to a suspended intent: the next boot restores it rather than resuming it.
      await vi.waitFor(() => expect(persisted(intents)?.status).toBe('suspended'));
    } finally {
      await rt.dispose();
    }
  });

  it('keeps them when Emdash quits before the composer takes them', async () => {
    const intents = createMemorySessionIntentStore();
    const first = await workingWithTwoQueued(intents);
    await first.kill();
    expect(returnedTexts(first.rt)).toEqual(['queued one', 'queued two']);
    await first.rt.dispose();

    expect(persistedTexts(intents)).toEqual(['queued one', 'queued two']);
    const next = await restart(intents);
    try {
      expect(returnedTexts(next.rt)).toEqual(['queued one', 'queued two']);
      expect(state(next.rt)?.suspended).toBe(true);
    } finally {
      await next.rt.dispose();
    }
  });

  it('keeps them across a second quit, until the composer takes them', async () => {
    const intents = createMemorySessionIntentStore();
    const first = await workingWithTwoQueued(intents);
    await first.kill();
    await first.rt.dispose();
    const second = await restart(intents);
    try {
      expect(returnedTexts(second.rt)).toEqual(['queued one', 'queued two']);
    } finally {
      await second.rt.dispose();
    }

    const third = await restart(intents);
    try {
      expect(returnedTexts(third.rt)).toEqual(['queued one', 'queued two']);
    } finally {
      await third.rt.dispose();
    }
  });

  it('stops writing them once the composer has taken them back', async () => {
    const intents = createMemorySessionIntentStore();
    const first = await workingWithTwoQueued(intents);
    await first.kill();
    await first.rt.dispose();
    const second = await restart(intents);
    const returned = state(second.rt)!.returnedPrompts!;
    for (const prompt of returned) second.rt.deleteQueuedPrompt(CONVERSATION, prompt.id);
    expect(state(second.rt)?.returnedPrompts).toBeUndefined();
    await second.rt.dispose();

    expect(persistedTexts(intents)).toEqual([]);
    const third = await restart(intents);
    try {
      expect(returnedTexts(third.rt)).toEqual([]);
    } finally {
      await third.rt.dispose();
    }
  });

  it('keeps text, edit and attachments, in queue order', async () => {
    const intents = createMemorySessionIntentStore();
    const h = makeAcpHarness({ intents, lifecycle: { activationDrainTimeoutMs: 1000 } });
    const turn = deferred<{ stopReason: 'end_turn' }>();
    h.agent.prompt.mockImplementationOnce(async () => turn.promise);
    const rt = new AcpRuntime(h.deps);
    const attachments = [{ type: 'attachment', id: 'asset', mimeType: 'image/png' }] as const;
    try {
      await rt.startSession(input(), 'resume');
      const first = rt.sendPrompt(CONVERSATION, { text: 'first' });
      await vi.waitFor(() => expect(h.agent.prompt).toHaveBeenCalledTimes(1));
      for (const text of ['A', 'B']) await rt.sendPrompt(CONVERSATION, { text });
      const [head] = state(rt)!.queuedPrompts;
      rt.editQueuedPrompt(CONVERSATION, head!.id, {
        text: 'A edited',
        attachments: [...attachments],
      });
      h.agent.closeConnection();
      turn.reject(new Error('ACP connection closed'));
      await first;
      h.lastChild.emitExit(1);
      await vi.waitFor(() => expect(returnedTexts(rt)).toHaveLength(2));
    } finally {
      await rt.dispose();
    }

    const next = await restart(intents);
    try {
      expect(state(next.rt)?.returnedPrompts).toMatchObject([
        { text: 'A edited', attachments: [{ id: 'asset', mimeType: 'image/png' }] },
        { text: 'B' },
      ]);
    } finally {
      await next.rt.dispose();
    }
  });

  it('an intent written before this change restores with no held prompts', async () => {
    const intents = createMemorySessionIntentStore();
    const seeded = await workingWithTwoQueued(intents);
    await seeded.kill();
    await seeded.rt.dispose();
    // What v1.2.17 and earlier wrote: no held prompts at all.
    const legacy = { ...(persisted(intents)!.payload as Record<string, unknown>) };
    delete legacy.heldPrompts;
    for (const stored of intents.snapshot()) {
      if (stored.conversationId !== CONVERSATION) continue;
      (stored as { payload: unknown }).payload = legacy;
    }

    const next = await restart(intents);
    try {
      expect(returnedTexts(next.rt)).toEqual([]);
      expect(state(next.rt)?.suspended).toBe(true);
    } finally {
      await next.rt.dispose();
    }
  });

  it('leaves a prompt still queued while the agent runs unwritten', async () => {
    const intents = createMemorySessionIntentStore();
    const { rt } = await workingWithTwoQueued(intents);
    try {
      // Teardown sends that queue into the session, so writing it here could hand back a
      // message the agent did receive.
      expect(persistedTexts(intents)).toEqual([]);
    } finally {
      await rt.dispose();
    }
  });
});
