import { ok, type Result } from '@emdash/shared';
import { createManualClock, deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { AcpRuntime } from './runtime';
import type { AcpRuntimeDeps } from './types';

const ID = 'conv-options';
const DRAIN_MS = 30;

describe('ACP option changes the agent does not answer', () => {
  describe.each(['the requested option', 'a reapplied option'] as const)('for %s', (hung) => {
    async function hangChange() {
      const s = await setup({ lifecycle: { activationDrainTimeoutMs: DRAIN_MS } });
      const id = hung === 'the requested option' ? 'model' : 'effort';
      const late = s.hang(id);
      const change = s.runtime.setOption(ID, 'model', 'large');
      await s.asked(id);
      return { ...s, late, change };
    }

    function expectEnded(result: Result<unknown, unknown>) {
      if (hung === 'the requested option') {
        expect(result).toMatchObject({ success: false, error: { type: 'set_config_failed' } });
      } else {
        expect(result).toMatchObject({
          success: true,
          data: { reapplyFailures: [{ configId: 'effort', error: { type: 'set_config_failed' } }] },
        });
      }
    }

    it('stops, and starts again with the choice the agent accepted', async () => {
      const { runtime, h, change, late, savedOptions } = await hangChange();
      expect(await within(runtime.stopSession(ID))).toEqual(ok());
      expectEnded(await within(change));
      const model = hung === 'the requested option' ? 'small' : 'large';
      await vi.waitFor(() => expect(savedOptions()).toEqual({ model, effort: 'high' }));

      expect(
        await within(runtime.startSession(makeStartInput({ conversationId: ID }), 'resume'))
      ).toEqual(ok({ sessionId: 'session-1' }));
      expect(h.agent.loadSession).toHaveBeenCalledOnce();
      expect(await runtime.sendPrompt(ID, { text: 'after restart' })).toEqual(
        ok({ queued: false })
      );

      const before = peek(runtime.sessionLiveModels(ID)!.states.config);
      late.answer({ model: 'large', effort: 'low' });
      await nextTask();
      expect(peek(runtime.sessionLiveModels(ID)!.states.config)).toEqual(before);
    });

    it('deletes', async () => {
      const { runtime, h, change, late, intents } = await hangChange();
      expect(await within(runtime.terminateSession(ID))).toEqual(ok());
      expect(await within(change)).toMatchObject({
        success: false,
        error: { type: 'conversation_not_found' },
      });
      expect(h.agent.closeSession).toHaveBeenCalledWith({ sessionId: 'session-1' });
      late.answer({ model: 'large', effort: 'high' });
      await nextTask();
      expect(intents.snapshot()).toEqual([]);
      expect(runtime.manager.inspect()).toEqual({
        retained: [],
        indexedSuspended: [],
        running: [],
        materializing: [],
        pendingEvictions: [],
      });
    });

    it('deletes while a stop is waiting', async () => {
      const { runtime, change, intents } = await hangChange();
      const stopping = runtime.stopSession(ID);
      expect(await within(runtime.terminateSession(ID))).toEqual(ok());
      await within(Promise.all([stopping, change]));
      expect(intents.snapshot()).toEqual([]);
    });

    it('quits', async () => {
      const { runtime, change } = await hangChange();
      await within(runtime.dispose());
      await within(change);
    });
  });

  it.each(['new', 'saved'] as const)(
    'stops a start that applies an unanswered option to a %s session, then starts again',
    async (kind) => {
      const s = await setup({ lifecycle: { activationDrainTimeoutMs: DRAIN_MS }, start: false });
      s.hang('model');
      const input = makeStartInput({
        conversationId: ID,
        sessionId: kind === 'saved' ? 'session-1' : null,
        options: { model: 'large' },
      });
      const starting = s.runtime.startSession(input, 'resume');
      await s.asked('model');

      expect(await within(s.runtime.stopSession(ID))).toEqual(ok());
      expect((await within(starting)).success).toBe(false);

      s.answerAll();
      expect(await within(s.runtime.startSession(input, 'resume'))).toEqual(
        ok({ sessionId: 'session-1' })
      );
      expect(s.selected.model).toBe('large');
    }
  );

  it('deletes a conversation whose start applies an unanswered option', async () => {
    const s = await setup({ start: false });
    s.hang('model');
    const starting = s.runtime.startSession(
      makeStartInput({ conversationId: ID, options: { model: 'large' } }),
      'resume'
    );
    await s.asked('model');
    expect(await within(s.runtime.terminateSession(ID))).toEqual(ok());
    expect((await within(starting)).success).toBe(false);
    expect(s.runtime.manager.inspect().retained).toEqual([]);
  });

  it('fails the change after a time limit, and shows what the agent reports later', async () => {
    const clock = createManualClock();
    const { runtime, h, hang, asked, savedOptions } = await setup({ clock });
    const late = hang('model');
    const change = runtime.setOption(ID, 'model', 'large');
    await asked('model');
    const prompt = runtime.sendPrompt(ID, { text: 'next' });
    await nextTask();
    expect(h.agent.prompt).not.toHaveBeenCalled();

    await clock.advanceBy(25_000);
    expect(await within(change)).toMatchObject({
      success: false,
      error: {
        type: 'set_config_failed',
        cause: { message: 'The agent did not answer the option change in time.' },
      },
    });
    expect(await within(prompt)).toEqual(ok({ queued: false }));
    expect(savedOptions()).toEqual({ model: 'small', effort: 'high' });

    late.answer({ model: 'large', effort: 'high' });
    await nextTask();
    expect(shown(runtime, 'model')).toBe('large');
    expect(savedOptions()).toEqual({ model: 'small', effort: 'high' });
  });

  it('gives the requested and the reapplied options one time limit together', async () => {
    const clock = createManualClock();
    const { runtime, hang, asked, savedOptions } = await setup({ clock });
    const model = hang('model');
    hang('effort');
    const change = runtime.setOption(ID, 'model', 'large');
    await asked('model');
    await clock.advanceBy(20_000);
    model.answer({ model: 'large', effort: 'low' });
    await asked('effort');
    await clock.advanceBy(5_000);
    expect(await within(change)).toMatchObject({
      success: true,
      data: { reapplyFailures: [{ configId: 'effort' }] },
    });
    await vi.waitFor(() => expect(savedOptions()).toEqual({ model: 'large', effort: 'high' }));
  });

  it('counts the time a change waits behind another one', async () => {
    const clock = createManualClock();
    const { runtime, h, hang, asked, savedOptions } = await setup({ clock });
    hang('model');
    const first = runtime.setOption(ID, 'model', 'large');
    const sameTime = runtime.setOption(ID, 'effort', 'low');
    await asked('model');
    await clock.advanceBy(10_000);
    const later = runtime.setOption(ID, 'effort', 'low');
    await clock.advanceBy(15_000);
    const timedOut = { success: false, error: { type: 'set_config_failed' } };
    expect(await within(first)).toMatchObject(timedOut);
    expect(await within(sameTime)).toMatchObject(timedOut);
    expect(await within(later)).toEqual(ok({ reapplyFailures: [] }));
    const sent = h.agent.setSessionConfigOption.mock.calls.map(([request]) => request.configId);
    expect(sent).toEqual(['model', 'effort']);
    await vi.waitFor(() => expect(savedOptions()).toEqual({ model: 'small', effort: 'low' }));
  });

  it('does not let a late answer replace the answer to a newer change', async () => {
    const clock = createManualClock();
    const { runtime, hang, asked, answerAll } = await setup({ clock });
    const late = hang('model');
    const change = runtime.setOption(ID, 'model', 'large');
    await asked('model');
    await clock.advanceBy(25_000);
    await change;
    answerAll();
    expect(await runtime.setOption(ID, 'effort', 'low')).toEqual(ok({ reapplyFailures: [] }));
    late.answer({ model: 'large', effort: 'high' });
    await nextTask();
    expect(shown(runtime, 'effort')).toBe('low');
  });
});

describe('ACP option changes the agent answers slowly', () => {
  it('saves a change answered while a stop waits for it', async () => {
    const { runtime, hang, asked, savedOptions } = await setup();
    const slow = hang('model');
    const change = runtime.setOption(ID, 'model', 'large');
    await asked('model');
    const stopping = runtime.stopSession(ID);
    await nextTask();
    slow.answer({ model: 'large', effort: 'high' });
    expect(await within(change)).toEqual(ok({ reapplyFailures: [] }));
    expect(await within(stopping)).toEqual(ok());
    await vi.waitFor(() => expect(savedOptions()).toEqual({ model: 'large', effort: 'high' }));
  });

  it('applies the change and its reapplied options before the next prompt', async () => {
    const { runtime, h, hang, asked, selected } = await setup();
    const slow = hang('model');
    const change = runtime.setOption(ID, 'model', 'large');
    await asked('model');
    const prompt = runtime.sendPrompt(ID, { text: 'use the new model' });
    await nextTask();
    expect(h.agent.prompt).not.toHaveBeenCalled();
    slow.answer({ model: 'large', effort: 'low' });
    expect(await within(change)).toEqual(ok({ reapplyFailures: [] }));
    expect(await within(prompt)).toEqual(ok({ queued: false }));
    expect(selected).toEqual({ model: 'large', effort: 'high' });
  });

  it('does not count a session as idle while an option changes', async () => {
    const clock = createManualClock();
    const { runtime, hang, asked } = await setup({
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 }, sweepIntervalMs: 60_000 },
    });
    const slow = hang('model');
    const change = runtime.setOption(ID, 'model', 'large');
    await asked('model');
    await clock.advanceBy(10_000);
    const sweeping = runtime.manager.sweepNow();
    await nextTask();
    expect(runtime.manager.inspect().pendingEvictions).toEqual([]);
    slow.answer({ model: 'large', effort: 'high' });
    expect(await within(change)).toEqual(ok({ reapplyFailures: [] }));
    await sweeping;
    await runtime.manager.sweepNow();
    expect(runtime.manager.inspect().running).toEqual([]);
  });
});

type Selected = { model: string; effort: string };

/** An agent with two options, where choosing a model resets the effort to low. */
async function setup({
  start = true,
  ...deps
}: Partial<AcpRuntimeDeps> & { start?: boolean } = {}) {
  const intents = createMemorySessionIntentStore();
  const h = makeAcpHarness({ intents, ...deps });
  const selected: Selected = { model: 'small', effort: 'high' };
  const hung = new Map<string, ReturnType<typeof deferred<Selected>>>();
  h.agent.newSession.mockImplementation(async () => ({
    sessionId: 'session-1',
    configOptions: catalog(selected),
  }));
  h.agent.loadSession.mockImplementation(async () => ({ configOptions: catalog(selected) }));
  h.agent.setSessionConfigOption.mockImplementation(async ({ configId, value }) => {
    const pending = hung.get(configId);
    if (pending) {
      hung.delete(configId);
      Object.assign(selected, await pending.promise);
    } else if (configId === 'model') Object.assign(selected, { model: value, effort: 'low' });
    else Object.assign(selected, { [configId]: value });
    return { configOptions: catalog(selected) };
  });
  const runtime = new AcpRuntime(h.deps);
  onTestFinished(async () => {
    await within(runtime.dispose());
  });
  if (start) {
    const input = makeStartInput({
      conversationId: ID,
      options: { model: 'small', effort: 'high' },
    });
    expect((await runtime.startSession(input, 'resume')).success).toBe(true);
  }
  return {
    runtime,
    h,
    intents,
    selected,
    /** The agent leaves its next change of `id` unanswered until `answer`. */
    hang(id: string) {
      const pending = deferred<Selected>();
      hung.set(id, pending);
      return { answer: (selection: Selected) => pending.resolve(selection) };
    },
    answerAll: () => hung.clear(),
    asked: (id: string) =>
      vi.waitFor(() =>
        expect(h.agent.setSessionConfigOption).toHaveBeenCalledWith(
          expect.objectContaining({ configId: id })
        )
      ),
    savedOptions: () =>
      (intents.snapshot()[0]?.payload as { configured?: { options?: unknown } } | undefined)
        ?.configured?.options,
  };
}

function catalog({ model, effort }: Selected) {
  const select = (id: string, category: string, currentValue: string, values: string[]) => ({
    id,
    name: id,
    category,
    type: 'select',
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  });
  return [
    select('model', 'model', model, ['small', 'large']),
    select('effort', 'thought_level', effort, ['low', 'high']),
  ];
}

function shown(runtime: AcpRuntime, id: string): unknown {
  const config = peek(runtime.sessionLiveModels(ID)!.states.config);
  return config?.options?.find((option) => option.id === id)?.currentValue;
}

/** Fails instead of hanging the test when `promise` does not settle. */
async function within<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
