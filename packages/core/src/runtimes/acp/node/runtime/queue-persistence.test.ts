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
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { err } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import {
  createMemorySessionIntentStore,
  type SessionIntentStore,
} from '#services/session-intents/api';
import { createFileSessionIntentStore } from '#services/session-intents/node';
import { AcpRuntime } from './runtime';
import { persistedHeldPromptSchema } from './session-intent-schemas';

const CONVERSATION = 'conv-persisted';

const input = () => makeStartInput({ conversationId: CONVERSATION });

type MemorySessionIntentStore = ReturnType<typeof createMemorySessionIntentStore>;

function persisted(intents: MemorySessionIntentStore) {
  return intents.snapshot().find((intent) => intent.conversationId === CONVERSATION);
}

/** The prompts written with the intent: handed back in memory, not taken by the composer yet. */
function persistedTexts(intents: MemorySessionIntentStore): string[] {
  const payload = persisted(intents)?.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const heldPrompts = 'heldPrompts' in payload ? payload.heldPrompts : undefined;
  const parsed = persistedHeldPromptSchema.array().safeParse(heldPrompts);
  return parsed.success ? parsed.data.map((prompt) => prompt.text) : [];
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

const INTENT_KEY = `session-intents:acp:${CONVERSATION}`;

/** A real file-backed intent store, as the desktop app and workspace server configure it. */
function fileIntents(path: string): SessionIntentStore {
  return createFileSessionIntentStore({ path, scope: 'acp' });
}

async function withIntentFile(run: (path: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'emdash-queued-prompts-'));
  const path = join(directory, 'intents.json');
  try {
    await run(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

type StoredIntent = {
  status: string;
  payload: { heldPrompts?: unknown[] };
};

async function readIntentFile(path: string): Promise<StoredIntent> {
  const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, StoredIntent>;
  return stored[INTENT_KEY]!;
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

describe('held prompts in the real file-backed intent store', () => {
  it('keeps attachment references across a desktop/workspace-server restart and never writes hidden context', async () => {
    await withIntentFile(async (path) => {
      const attachments = [{ type: 'attachment', id: 'asset', mimeType: 'image/png' }] as const;
      const h = makeAcpHarness({
        intents: fileIntents(path),
        lifecycle: { activationDrainTimeoutMs: 1000 },
      });
      const turn = deferred<{ stopReason: 'end_turn' }>();
      h.agent.prompt.mockImplementationOnce(async () => turn.promise);
      const rt = new AcpRuntime(h.deps);
      try {
        await rt.startSession(input(), 'resume');
        const first = rt.sendPrompt(CONVERSATION, { text: 'first' });
        await vi.waitFor(() => expect(h.agent.prompt).toHaveBeenCalledTimes(1));
        await rt.sendPrompt(CONVERSATION, {
          text: 'A edited',
          hiddenContext: 'linked issue body that the composer cannot restore',
          attachments: [...attachments],
        });
        await rt.sendPrompt(CONVERSATION, { text: 'B' });
        h.agent.closeConnection();
        turn.reject(new Error('ACP connection closed'));
        await first;
        h.lastChild.emitExit(1);
        await vi.waitFor(() => expect(returnedTexts(rt)).toHaveLength(2));
      } finally {
        await rt.dispose();
      }

      // The file holds exactly what the composer restores: visible text and attachment refs.
      const raw = await readFile(path, 'utf8');
      expect(raw).not.toContain('linked issue body that the composer cannot restore');
      const stored = await readIntentFile(path);
      expect(stored.payload.heldPrompts).toEqual([
        {
          id: expect.any(String),
          text: 'A edited',
          attachments: [{ type: 'attachment', id: 'asset', mimeType: 'image/png' }],
        },
        { id: expect.any(String), text: 'B' },
      ]);

      // A new AcpRuntime on a new store instance is the app or workspace-server booting again.
      const next = await restart(fileIntents(path));
      try {
        const returned = state(next.rt)!.returnedPrompts!;
        expect(
          returned.map((prompt) => ({ text: prompt.text, attachments: prompt.attachments }))
        ).toEqual([
          {
            text: 'A edited',
            attachments: [{ type: 'attachment', id: 'asset', mimeType: 'image/png' }],
          },
          { text: 'B', attachments: undefined },
        ]);
        expect(returned[0]?.hiddenContext).toBeUndefined();
      } finally {
        await next.rt.dispose();
      }
    });
  });

  it('restores a pre-change intent without heldPrompts with none held', async () => {
    await withIntentFile(async (path) => {
      const seeded = await workingWithTwoQueued(fileIntents(path));
      await seeded.kill();
      await seeded.rt.dispose();

      // What v1.2.17 and earlier wrote: no held prompts at all.
      const file = JSON.parse(await readFile(path, 'utf8')) as Record<
        string,
        { payload: Record<string, unknown> }
      >;
      delete file[INTENT_KEY]!.payload.heldPrompts;
      await writeFile(path, JSON.stringify(file, null, 2), 'utf8');

      const next = await restart(fileIntents(path));
      try {
        expect(returnedTexts(next.rt)).toEqual([]);
        expect(state(next.rt)?.suspended).toBe(true);
      } finally {
        await next.rt.dispose();
      }
    });
  });

  it('does not resurrect a prompt when the final removal write fails', async () => {
    await withIntentFile(async (path) => {
      const seeded = await workingWithTwoQueued(fileIntents(path));
      await seeded.kill();
      await seeded.rt.dispose();

      const store = fileIntents(path);
      const saveIntentState = store.saveIntentState.bind(store);
      let failures = 1;
      vi.spyOn(store, 'saveIntentState').mockImplementation(async (input) => {
        const payload = input.payload as { heldPrompts?: unknown[] };
        if (failures > 0 && !payload.heldPrompts?.length) {
          failures -= 1;
          return err({ type: 'io', message: 'disk full' });
        }
        return saveIntentState(input);
      });

      const second = await restart(store);
      try {
        for (const prompt of state(second.rt)!.returnedPrompts!) {
          second.rt.deleteQueuedPrompt(CONVERSATION, prompt.id);
        }
        // The removal write failed once; the handle must not acknowledge the empty list yet.
        await vi.waitFor(() => expect(failures).toBe(0));
      } finally {
        await second.rt.dispose();
      }

      // Restart after the failed write: the prompt must not come back.
      const third = await restart(fileIntents(path));
      try {
        expect(returnedTexts(third.rt)).toEqual([]);
        expect((await readIntentFile(path)).payload.heldPrompts ?? []).toEqual([]);
      } finally {
        await third.rt.dispose();
      }
    });
  });
});
