import type { SessionNotification, SessionUpdate } from '@agentclientprotocol/sdk';
import { isOk } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import { FakeAcpAgent, makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { AcpRuntime } from './runtime';

/** Seeded PRNG (mulberry32): each seed replays the same interleaving. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
    chance: (p: number) => next() < p,
  };
}

const SEEDS = Number(process.env.ACP_RANDOM_SEEDS ?? 2000);
const STEPS = 30;

type Meta = { parent?: string | null; agent?: boolean; background?: boolean; agentId?: string };

/** Test enrich: `_meta.test` sets the parent call and marks Agent calls. */
const enrich = (event: NormalizedEvent, raw: SessionUpdate): NormalizedEvent => {
  const meta = (raw as { _meta?: { test?: Meta } })._meta?.test;
  if (!meta || !('toolCallId' in event) || !event.toolCallId) return event;
  if (meta.agent) {
    return {
      kind: 'subagent',
      operation: event.kind === 'tool_call' ? 'start' : 'update',
      toolCallId: event.toolCallId,
      title: 'Agent',
      status: meta.background ? 'in_progress' : 'pending',
      parentToolCallId: meta.parent ?? null,
      background: meta.background,
      agentId: meta.agentId,
    };
  }
  return 'parentToolCallId' in event ? { ...event, parentToolCallId: meta.parent ?? null } : event;
};

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Awaits a runtime call under fake timers: advances fake time in rounds until it settles.
 * Rounds are counted, not timed.
 */
async function drive<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true)
  );
  for (let round = 0; round < 200 && !settled; round++) {
    await tick();
    if (!settled) await vi.advanceTimersByTimeAsync(1000);
  }
  return promise;
}

interface Child {
  id: string;
  runCall: string | null;
  active: boolean;
  /** Cancels the agent received for this child's current run. */
  cancels: number;
  /** Steps of the current run (a resume or steer) not delivered yet, in delivery order. */
  pending: ('running' | 'link')[];
}

async function runSeed(seed: number): Promise<void> {
  const r = rng(seed);
  const fail = (message: string): never => {
    throw new Error(`seed ${seed}: ${message}`);
  };
  const agent = new FakeAcpAgent();
  const h = makeAcpHarness({
    acpBehavior: {
      buildSpawn: () => ({ command: '/fake/node', args: ['agent.js'], env: {} }),
      connect: agent.behavior.connect,
      enrich,
    },
  });
  const rt = new AcpRuntime(h.deps);
  const conversationId = `conv-random-${seed}`;
  if (!isOk(await drive(rt.startSession(makeStartInput({ conversationId }), 'resume')))) {
    fail('session did not start');
  }
  let client = agent.capturedClient!;
  const prompts: ReturnType<typeof deferred<{ stopReason: 'end_turn' | 'cancelled' }>>[] = [];
  agent.prompt.mockImplementation(() => {
    const turn = deferred<{ stopReason: 'end_turn' | 'cancelled' }>();
    prompts.push(turn);
    return turn.promise;
  });
  let slowParent: ReturnType<typeof deferred<Record<string, never>>> | null = null;
  agent.cancel.mockImplementation(async ({ sessionId }: { sessionId: string }) => {
    if (sessionId === 'session-1' && slowParent) return slowParent.promise;
    return {};
  });

  const callNumbers = new Map<string, number>();
  let nextCall = 0;
  let mark = -1;
  const children: Child[] = [];
  let ids = 0;
  let tornDown = false;
  /** Agent calls reported whose child is announced in a later step. */
  const pendingLaunches: string[] = [];

  const send = (params: SessionNotification) => client.sessionUpdate(params);
  const parentCall = async (meta: Meta) => {
    const toolCallId = `call-${ids++}`;
    await send({
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: 'Run',
        kind: 'execute',
        status: 'pending',
        _meta: { test: meta },
      } as SessionUpdate,
    });
    callNumbers.set(toolCallId, nextCall++);
    return toolCallId;
  };
  const childCancels = (id: string) =>
    agent.cancel.mock.calls.filter(([params]) => params.sessionId === id).length;
  const live = rt.sessionLiveModels(conversationId)!;
  const snapshot = () => {
    const state = rt.getSessionState(conversationId);
    return JSON.stringify({
      lifecycle: state.lifecycle,
      queuedPrompts: state.queuedPrompts.map((prompt) => prompt.id),
      isGenerating: state.isGenerating,
      agentTurnActive: state.agentTurnActive,
      backgroundAgentCount: state.backgroundAgentCount,
      usage: peek(live.states.usage),
      activeTurn: peek(live.states.state)?.transcript?.activeTurn?.id ?? null,
    });
  };

  for (let step = 0; step < STEPS && !tornDown; step++) {
    const cancelsBefore = new Map(children.map((child) => [child.id, childCancels(child.id)]));
    const action = r.int(12);
    if (action === 0) {
      // A user prompt: starts a turn, or queues behind running work.
      void rt.sendPrompt(conversationId, { text: `prompt ${ids++}` });
    } else if (action === 1 && r.chance(0.4)) {
      // The parent reports an Agent call; its child is announced in a later step.
      if (pendingLaunches.length > 0 && r.chance(0.6)) {
        const callId = pendingLaunches.splice(r.int(pendingLaunches.length), 1)[0]!;
        const childId = `child-${ids++}`;
        await send({
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: childId,
            state: { state: 'running' },
          } as SessionUpdate,
        });
        const child: Child = { id: childId, runCall: null, active: true, cancels: 0, pending: [] };
        children.push(child);
        await send({
          sessionId: childId,
          update: {
            sessionUpdate: 'session_message',
            messageId: callId,
            senderSessionId: 'session-1',
            recipientSessionId: childId,
            content: [{ type: 'text', text: 'prompt' }],
          } as unknown as SessionUpdate,
        });
        child.runCall = callId;
        // A run whose call existed at a Stop is cancelled as soon as it is linked.
        const run = callNumbers.get(callId)!;
        if (run <= mark && childCancels(childId) === 0)
          fail(`step ${step}: ${childId} linked after a Stop covering its call was not cancelled`);
      } else {
        pendingLaunches.push(await parentCall({ agent: true }));
      }
    } else if (action === 1) {
      // The parent launches a child: Agent call, announcement, then the link.
      const childId = `child-${ids++}`;
      const resultFirst = r.chance(0.2);
      const callId = await parentCall({
        agent: true,
        ...(resultFirst ? { background: true, agentId: childId } : {}),
      });
      await send({
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: childId,
          state: { state: 'running' },
        } as SessionUpdate,
      });
      const child: Child = {
        id: childId,
        runCall: resultFirst ? callId : null,
        active: true,
        cancels: 0,
        pending: [],
      };
      children.push(child);
      if (!resultFirst || r.chance(0.5)) {
        await send({
          sessionId: childId,
          update: {
            sessionUpdate: 'session_message',
            messageId: callId,
            senderSessionId: 'session-1',
            recipientSessionId: childId,
            content: [{ type: 'text', text: 'prompt' }],
          } as unknown as SessionUpdate,
        });
        child.runCall = callId;
      }
    } else if (action === 2 || action === 3) {
      // A child tool event with a good, missing or wrong parent: invariant (1).
      if (children.length > 0) {
        const child = r.pick(children);
        await tick();
        const before = snapshot();
        const parent = r.pick([null, child.runCall, `wrong-${ids++}`]);
        await send({
          sessionId: child.id,
          update: {
            sessionUpdate: r.chance(0.5) ? 'tool_call' : 'tool_call_update',
            toolCallId: `c-${ids++}`,
            title: 'Run',
            kind: 'execute',
            status: 'pending',
            _meta: { test: { parent } },
          } as SessionUpdate,
        });
        if (r.chance(0.3)) {
          await send({
            sessionId: child.id,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `nested-agent-${ids++}`,
              title: 'Agent',
              kind: 'other',
              status: 'pending',
              _meta: {
                test: { agent: true, background: true, agentId: `grandchild-${ids++}`, parent },
              },
            } as SessionUpdate,
          });
        }
        await tick();
        if (snapshot() !== before)
          fail(`step ${step}: a child tool event changed ${before} to ${snapshot()}`);
      }
    } else if (action === 4) {
      // A child's run ends (or a stray `running` for the same run arrives).
      const settled = children.filter((child) => child.pending.length === 0);
      if (settled.length > 0) {
        const child = r.pick(settled);
        const state = child.active ? r.pick(['idle', 'running'] as const) : 'idle';
        await send({
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: child.id,
            state: { state },
          } as SessionUpdate,
        });
        child.active = state !== 'idle';
        if (!child.active) child.cancels = 0;
      }
    } else if (action === 5) {
      // Stop, sometimes with a parent cancel that resolves later.
      slowParent = r.chance(0.3) ? deferred<Record<string, never>>() : null;
      // A run whose link is still pending is decided when the link arrives (checked below).
      const covered = children.filter((child) => {
        if (!child.active || child.cancels > 0 || child.pending.includes('link')) return false;
        const run = child.runCall === null ? undefined : callNumbers.get(child.runCall);
        return run === undefined || run <= nextCall - 1;
      });
      mark = nextCall - 1;
      const stopped = rt.cancelTurn(conversationId);
      await tick();
      for (const child of covered) {
        if (childCancels(child.id) === (cancelsBefore.get(child.id) ?? 0)) {
          fail(`step ${step}: Stop did not cancel ${child.id}`);
        }
      }
      if (slowParent && r.chance(0.5)) {
        // Work goes on before the parent cancel resolves.
        prompts.shift()?.resolve({ stopReason: 'cancelled' });
        await tick();
      }
      slowParent?.resolve({});
      slowParent = null;
      await drive(stopped);
    } else if (action === 6) {
      // The oldest pending turn ends.
      prompts.shift()?.resolve({ stopReason: r.pick(['end_turn', 'cancelled'] as const) });
      await tick();
    } else if (action === 7) {
      // A resume (idle child) or a steer (running child): a new parent call starts a new run.
      // Its `running` update (resume only) and its link arrive in later steps, in either order.
      const settled = children.filter((child) => child.pending.length === 0 && child.runCall);
      if (settled.length > 0) {
        const child = r.pick(settled);
        const callId = await parentCall({});
        child.pending = child.active
          ? ['link']
          : r.chance(0.5)
            ? ['running', 'link']
            : ['link', 'running'];
        child.runCall = callId;
        child.cancels = 0;
      }
    } else if (action === 10) {
      // The next step of a pending resume or steer arrives.
      const waiting = children.filter((child) => child.pending.length > 0);
      if (waiting.length > 0) {
        const child = r.pick(waiting);
        const next = child.pending.shift()!;
        if (next === 'running') {
          await send({
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: child.id,
              state: { state: 'running' },
            } as SessionUpdate,
          });
          child.active = true;
        } else {
          await send({
            sessionId: child.id,
            update: {
              sessionUpdate: 'session_message',
              messageId: child.runCall,
              senderSessionId: 'session-1',
              recipientSessionId: child.id,
              content: [{ type: 'text', text: 'again' }],
            } as unknown as SessionUpdate,
          });
        }
      }
    } else if (action === 11 && r.chance(0.15)) {
      // Close and reopen the conversation; the agent announces its children again under
      // their durable ids. A conversation's own child is never rejected: Stop cancels it.
      const suspended = rt.stopSession(conversationId);
      for (let round = 0; round < 50 && prompts.length > 0; round++) {
        while (prompts.length > 0) prompts.shift()!.resolve({ stopReason: 'cancelled' });
        await tick();
      }
      await drive(suspended);
      if (!isOk(await drive(rt.startSession(makeStartInput({ conversationId }), 'resume')))) {
        fail(`step ${step}: the conversation did not reopen`);
      }
      client = agent.capturedClient!;
      callNumbers.clear();
      nextCall = 0;
      mark = -1;
      const reopened = children.splice(0, children.length);
      for (const old of reopened) {
        const launch = await parentCall({ agent: true });
        await send({
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: old.id,
            state: { state: 'running' },
          } as SessionUpdate,
        });
        await send({
          sessionId: old.id,
          update: {
            sessionUpdate: 'session_message',
            messageId: launch,
            senderSessionId: 'session-1',
            recipientSessionId: old.id,
            content: [{ type: 'text', text: 'replayed' }],
          } as unknown as SessionUpdate,
        });
        children.push({ id: old.id, runCall: launch, active: true, cancels: 0, pending: [] });
      }
      if (reopened.length > 0) {
        const before = new Map(children.map((child) => [child.id, childCancels(child.id)]));
        mark = nextCall - 1;
        await drive(rt.cancelTurn(conversationId));
        for (const child of children) {
          if (childCancels(child.id) === before.get(child.id)) {
            fail(
              `step ${step}: after the reopen, Stop did not cancel the conversation's own child ${child.id}`
            );
          }
          child.cancels = 1;
        }
        continue;
      }
    } else if (action === 8) {
      // A quiet period passes: an agent-initiated turn may end and release the queue.
      await vi.advanceTimersByTimeAsync(300);
      await tick();
    } else if (action === 9 && r.chance(0.1)) {
      // Teardown: nothing reaches the conversation afterwards (invariant 4).
      const suspended = rt.stopSession(conversationId);
      for (let round = 0; round < 50 && prompts.length > 0; round++) {
        while (prompts.length > 0) prompts.shift()!.resolve({ stopReason: 'cancelled' });
        await tick();
      }
      await drive(suspended);
      tornDown = true;
      const cancelsAtTeardown = agent.cancel.mock.calls.length;
      for (const child of children) {
        await send({
          sessionId: child.id,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: `after-${ids++}`,
            title: 'Run',
            kind: 'execute',
            status: 'pending',
            _meta: { test: { parent: child.runCall } },
          } as SessionUpdate,
        });
      }
      await tick();
      if (rt.getSessionState(conversationId).transcript !== null) {
        const items = peek(live.states.state)?.transcript?.activeTurn?.items ?? [];
        if (
          items.some((item) => 'toolCallId' in item && String(item.toolCallId).startsWith('after-'))
        ) {
          fail('a child event reached the conversation after teardown');
        }
      }
      if (agent.cancel.mock.calls.length !== cancelsAtTeardown) fail('cancel sent after teardown');
    }

    // A fully delivered run whose call existed at a Stop is cancelled.
    for (const child of children) {
      if (!child.active || child.pending.length > 0 || child.cancels > 0 || !child.runCall)
        continue;
      const added = childCancels(child.id) - (cancelsBefore.get(child.id) ?? 0);
      const run = callNumbers.get(child.runCall);
      if (added === 0 && run !== undefined && run <= mark) {
        fail(`step ${step}: ${child.id} (run ${run}) is covered by a Stop but was never cancelled`);
      }
    }
    // Invariant (3): no child cancelled more than once per run, and never a run whose call
    // came after every Stop.
    for (const child of children) {
      const added = childCancels(child.id) - (cancelsBefore.get(child.id) ?? 0);
      if (added === 0) continue;
      const run = child.runCall === null ? undefined : callNumbers.get(child.runCall);
      if (run !== undefined && run > mark)
        fail(`step ${step}: cancelled ${child.id} whose run ${run} is above mark ${mark}`);
      child.cancels += added;
      if (child.cancels > 1)
        fail(`step ${step}: ${child.id} cancelled ${child.cancels} times in one run`);
    }
  }
  // Settle every turn, including queued prompts the settling dispatches, before disposing.
  for (let round = 0; round < 50 && prompts.length > 0; round++) {
    while (prompts.length > 0) prompts.shift()!.resolve({ stopReason: 'end_turn' });
    await tick();
  }
  await drive(rt.dispose());
}

describe('Stop and child routing under random interleavings', () => {
  // The cell ends an agent-initiated turn after a quiet period (a 250 ms timer). Fake
  // timers make that happen only in the step that advances them, so a step's state change
  // is caused by that step's event alone.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it(`keeps the limits for ${SEEDS} seeds`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEEDS && failures.length < 5; seed++) {
      try {
        await runSeed(seed);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    expect(failures).toEqual([]);
  }, 0);
});
