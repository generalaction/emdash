import type { SessionNotification } from '@agentclientprotocol/sdk';
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import type { AcpConnectionContext } from '#runtimes/acp/node/connection/source';
import { SessionRouter, type SessionRouteTarget } from './session-router';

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

const OWNER = 'claude:/repo:1';
const SEEDS = Number(process.env.ACP_RANDOM_SEEDS ?? 10000);
const STEPS = 60;

function connection(generation: number): AcpConnectionContext {
  return {
    key: 'claude:/repo',
    generation,
    providerId: 'claude',
    cwd: '/repo',
    env: {},
    normalize: vi.fn(),
  };
}

interface ModelChild {
  id: string;
  conversation: string;
  parentSession: string;
  launchCall: string | null;
  runCall: string | null;
  active: boolean;
  /** Cancels sent for the current run (claims at Stop or due later). */
  cancelsThisRun: number;
  ownCalls: Set<string>;
}

interface ModelConversation {
  id: string;
  rootSession: string;
  registered: boolean;
  callNumbers: Map<string, number>;
  nextCall: number;
  maxMark: number;
}

/**
 * Drives the router through a random interleaving and checks, after every event:
 * (2) deliveries reach only the child's owner, and child tool events always nest;
 * (3) Stop cancels each covered child once per run and never a child whose run call
 *     came after every Stop of its conversation;
 * (4) nothing reaches a conversation after its teardown.
 */
function runSeed(seed: number): void {
  const r = rng(seed);
  const deliveries: { conversationId: string; via: 'update' | 'permission' | 'terminal' }[] = [];
  const due: { conversationId: string; childSessionId: string }[] = [];
  const target: SessionRouteTarget = {
    onSessionUpdate: (conversationId, _c, _p, event) => {
      deliveries.push({ conversationId, via: 'update' });
      lastEvent = event;
    },
    onPermissionRequest: async (conversationId) => {
      deliveries.push({ conversationId, via: 'permission' });
      return { outcome: { outcome: 'cancelled' } };
    },
    onCreateTerminal: async (conversationId) => {
      deliveries.push({ conversationId, via: 'terminal' });
      return { terminalId: 't' };
    },
    onChildStopDue: (conversationId, _c, childSessionId) => {
      due.push({ conversationId, childSessionId });
    },
  };
  let lastEvent: NormalizedEvent | null = null;
  const router = new SessionRouter(target, noopLogger);
  const conn = connection(1);
  const conversations: ModelConversation[] = ['conv-a', 'conv-b'].map((id, i) => ({
    id,
    rootSession: `root-${i}`,
    registered: true,
    callNumbers: new Map(),
    nextCall: 0,
    maxMark: -1,
  }));
  for (const conv of conversations) router.register(OWNER, conv.rootSession, conv.id);
  const children: ModelChild[] = [];
  let ids = 0;
  /** Agent calls reported but whose child is not announced yet. */
  const pendingLaunches: { conv: ModelConversation; callId: string; root: string }[] = [];
  let endLoad: (() => void) | null = null;
  let loadingConversation: string | null = null;

  const fail = (message: string) => {
    throw new Error(`seed ${seed}: ${message}`);
  };
  const ownerOf = (child: ModelChild) => conversations.find((c) => c.id === child.conversation);
  const isLive = (child: ModelChild) => ownerOf(child)?.registered === true;
  const liveChildren = () => children.filter(isLive);

  const parentCall = (
    conv: ModelConversation,
    kind: 'subagent' | 'tool_call',
    agentId?: string
  ) => {
    const callId = `call-${ids++}`;
    const event: NormalizedEvent =
      kind === 'subagent'
        ? {
            kind: 'subagent',
            toolCallId: callId,
            title: 'Agent',
            status: 'pending',
            parentToolCallId: null,
            ...(agentId ? { agentId, background: true } : {}),
          }
        : {
            kind: 'tool_call',
            toolCallId: callId,
            title: 'Run',
            toolKind: null,
            status: 'pending',
            parentToolCallId: null,
            diffs: [],
            locations: [],
          };
    router.onSessionUpdate(conn, notification(conv.rootSession, 'tool_call'), event);
    conv.callNumbers.set(callId, conv.nextCall++);
    return callId;
  };

  let expectDue: string[] = [];
  const linkRun = (child: ModelChild, conv: ModelConversation, callId: string) => {
    if (child.runCall === callId) return;
    const hadRun = child.runCall !== null;
    child.launchCall ??= callId;
    child.runCall = callId;
    if (hadRun) child.cancelsThisRun = 0;
    // A run linked after a Stop whose mark covers its call is due for cancel at once.
    const run = conv.callNumbers.get(callId);
    if (run !== undefined && run <= conv.maxMark && child.active && child.cancelsThisRun === 0) {
      expectDue.push(child.id);
    }
  };

  const countCancels = (before: number, beforeDue: number, claimed: string[]) => {
    for (const id of claimed) {
      const child = children.find((c) => c.id === id);
      if (!child) fail(`claimed unknown child ${id}`);
      child!.cancelsThisRun++;
    }
    for (const entry of due.slice(beforeDue)) {
      const child = children.find((c) => c.id === entry.childSessionId);
      if (!child) fail(`cancel due for unknown child ${entry.childSessionId}`);
      if (child!.conversation !== entry.conversationId) fail(`cancel due to wrong conversation`);
      child!.cancelsThisRun++;
    }
    void before;
  };

  for (let step = 0; step < STEPS; step++) {
    const deliveredBefore = deliveries.length;
    const dueBefore = due.length;
    lastEvent = null;
    expectDue = [];
    const conv = r.pick(conversations);
    const action = r.int(11);
    let expectDeliveryTo: string | null | undefined;
    let childToolEvent: ModelChild | null = null;
    let ownBefore: Set<string> | null = null;

    if (action === 0 && conv.registered) {
      // The parent reports a tool call (sometimes an Agent call whose child comes later).
      const agentCall = r.chance(0.6);
      const callId = parentCall(conv, agentCall ? 'subagent' : 'tool_call');
      if (agentCall) pendingLaunches.push({ conv, callId, root: conv.rootSession });
      expectDeliveryTo = conv.id;
    } else if (action === 1 && pendingLaunches.length > 0 && r.chance(0.5)) {
      // A child of an earlier Agent call is announced and linked now (perhaps after a Stop).
      const launch = pendingLaunches.splice(r.int(pendingLaunches.length), 1)[0]!;
      if (launch.conv.registered && launch.conv.rootSession === launch.root) {
        const childId = `child-${ids++}`;
        router.onSessionUpdate(conn, announcement(launch.root, childId, 'running'), {
          kind: 'ignored',
        });
        const child: ModelChild = {
          id: childId,
          conversation: launch.conv.id,
          parentSession: launch.root,
          launchCall: null,
          runCall: null,
          active: true,
          cancelsThisRun: 0,
          ownCalls: new Set(),
        };
        children.push(child);
        router.onSessionUpdate(conn, message(childId, launch.callId, launch.root), {
          kind: 'ignored',
        });
        linkRun(child, launch.conv, launch.callId);
      }
    } else if (action === 1 && conv.registered) {
      // A child is launched: Agent call, announcement, and (usually) the parent's message.
      const childId = `child-${ids++}`;
      const launchBeforeAnnounce = r.chance(0.2);
      const callId = parentCall(conv, 'subagent', launchBeforeAnnounce ? childId : undefined);
      router.onSessionUpdate(conn, announcement(conv.rootSession, childId, 'running'), {
        kind: 'ignored',
      });
      const child: ModelChild = {
        id: childId,
        conversation: conv.id,
        parentSession: conv.rootSession,
        launchCall: null,
        runCall: null,
        active: true,
        cancelsThisRun: 0,
        ownCalls: new Set(),
      };
      children.push(child);
      if (launchBeforeAnnounce) linkRun(child, conv, callId);
      if (r.chance(0.8)) {
        router.onSessionUpdate(conn, message(childId, callId, conv.rootSession), {
          kind: 'ignored',
        });
        linkRun(child, conv, callId);
      } else if (!launchBeforeAnnounce && r.chance(0.5)) {
        // Launch result names the child after the announcement.
        router.onSessionUpdate(conn, notification(conv.rootSession, 'tool_call_update'), {
          kind: 'subagent',
          toolCallId: callId,
          title: 'Agent',
          status: 'in_progress',
          parentToolCallId: null,
          background: true,
          agentId: childId,
        });
        linkRun(child, conv, callId);
      }
    } else if (action === 2 || action === 3) {
      // A child tool event with a good, missing or wrong parent (or a colliding id).
      const pool = children.length > 0 ? children : null;
      const child = pool ? r.pick(pool) : null;
      if (child) {
        const owner = ownerOf(child);
        const collide = owner && owner.callNumbers.size > 0 && r.chance(0.05);
        const toolCallId = collide
          ? r.pick([...owner.callNumbers.keys()])
          : r.chance(0.3) && child.ownCalls.size > 0
            ? r.pick([...child.ownCalls])
            : `c-${ids++}`;
        const parentChoice = r.int(4);
        const parent =
          parentChoice === 0
            ? null
            : parentChoice === 1
              ? (child.launchCall ?? 'nope')
              : parentChoice === 2 && child.ownCalls.size > 0
                ? r.pick([...child.ownCalls])
                : `wrong-${ids++}`;
        const kind = r.chance(0.5) ? 'tool_call' : 'tool_call_update';
        router.onSessionUpdate(
          conn,
          notification(child.id, kind),
          kind === 'tool_call'
            ? {
                kind: 'tool_call',
                toolCallId,
                title: 'Run',
                toolKind: null,
                status: 'pending',
                parentToolCallId: parent,
                diffs: [],
                locations: [],
              }
            : { kind: 'tool_update', toolCallId, status: 'in_progress', parentToolCallId: parent }
        );
        childToolEvent = child;
        const forwardable =
          isLive(child) &&
          child.launchCall !== null &&
          !owner!.callNumbers.has(toolCallId) &&
          !children.some(
            (o) =>
              o !== child && o.conversation === child.conversation && o.ownCalls.has(toolCallId)
          );
        expectDeliveryTo = forwardable ? child.conversation : null;
        if (forwardable) {
          ownBefore = new Set(child.ownCalls);
          child.ownCalls.add(toolCallId);
        }
      }
    } else if (action === 4) {
      // A child's state changes.
      const child = children.length > 0 ? r.pick(children) : null;
      if (child && isLive(child)) {
        const state = r.pick(['idle', 'running', 'requires_action'] as const);
        router.onSessionUpdate(conn, announcement(child.parentSession, child.id, state), {
          kind: 'ignored',
        });
        child.active = state !== 'idle';
        expectDeliveryTo = child.conversation;
      }
    } else if (action === 5) {
      // A child is resumed by a new parent call (SendMessage) and its message.
      const child = children.length > 0 ? r.pick(children) : null;
      const owner = child ? ownerOf(child) : undefined;
      if (child && owner?.registered) {
        const callId = parentCall(owner, 'tool_call');
        router.onSessionUpdate(conn, announcement(child.parentSession, child.id, 'running'), {
          kind: 'ignored',
        });
        child.active = true;
        router.onSessionUpdate(conn, message(child.id, callId, child.parentSession), {
          kind: 'ignored',
        });
        linkRun(child, owner, callId);
      }
    } else if (action === 6) {
      // Stop.
      if (conv.registered) {
        const claimed = router.requestStop(OWNER, conv.id);
        conv.maxMark = Math.max(conv.maxMark, conv.nextCall - 1);
        for (const id of claimed) {
          const child = children.find((c) => c.id === id)!;
          if (child.conversation !== conv.id)
            fail(`Stop of ${conv.id} claimed ${id} of ${child.conversation}`);
          if (!child.active) fail(`Stop claimed idle child ${id}`);
          const run = child.runCall === null ? undefined : conv.callNumbers.get(child.runCall);
          if (run !== undefined && run > conv.maxMark) fail(`Stop claimed ${id} above the mark`);
        }
        // Every active child of this conversation whose run is at or below the mark, or not
        // tied to a known call, is covered by this Stop or an earlier claim on its run.
        for (const child of children) {
          if (child.conversation !== conv.id || !child.active) continue;
          const run = child.runCall === null ? undefined : conv.callNumbers.get(child.runCall);
          if (run !== undefined && run > conv.maxMark) continue;
          if (child.cancelsThisRun === 0 && !claimed.includes(child.id)) {
            fail(`Stop left active child ${child.id} (run ${run}) uncancelled`);
          }
        }
        countCancels(0, dueBefore, claimed);
      }
    } else if (action === 7) {
      // A permission request from a child, or from a forged child id on another connection.
      const child = children.length > 0 ? r.pick(children) : null;
      if (child) {
        const forged = r.chance(0.3);
        void router.onPermissionRequest(forged ? connection(2) : conn, permission(child.id));
        expectDeliveryTo =
          !forged && isLive(child) && child.cancelsThisRun === 0 ? child.conversation : null;
      }
    } else if (action === 8) {
      // Another conversation loads on the same connection, sometimes naming a live child id.
      if (!endLoad) {
        const live = liveChildren();
        const name = live.length > 0 && r.chance(0.5) ? r.pick(live).id : `loaded-${ids++}`;
        loadingConversation = 'conv-loading';
        endLoad = router.beginLoad(OWNER, name, loadingConversation);
      } else {
        endLoad();
        router.unregister(OWNER, loadingConversation!);
        endLoad = null;
        loadingConversation = null;
      }
    } else if (action === 9) {
      // A child terminal request.
      const child = children.length > 0 ? r.pick(children) : null;
      if (child) {
        const live = isLive(child);
        try {
          void router.onCreateTerminal(conn, { sessionId: child.id, command: 'ls' });
        } catch {
          // Torn-down children are not routed.
        }
        expectDeliveryTo = live ? child.conversation : null;
      }
    } else if (action === 10 && r.chance(0.3)) {
      // Teardown, then the conversation reopens with a new root session.
      router.unregister(OWNER, conv.id);
      conv.registered = false;
      for (const child of children) if (child.conversation === conv.id) child.active = false;
      if (r.chance(0.7)) {
        conv.rootSession = `reopened-root-${ids++}`;
        conv.callNumbers = new Map();
        conv.nextCall = 0;
        conv.maxMark = -1;
        router.register(OWNER, conv.rootSession, conv.id);
        conv.registered = true;
        // Children of the torn-down session are gone for good.
        for (const child of children)
          if (child.conversation === conv.id) child.conversation = `${conv.id}:gone:${ids++}`;
      }
    }

    // (2), (4): deliveries go to the expected conversation only.
    const newDeliveries = deliveries.slice(deliveredBefore);
    for (const delivery of newDeliveries) {
      if (delivery.conversationId.includes(':gone:')) fail('delivered to a torn-down conversation');
      if (
        !conversations.some((c) => c.id === delivery.conversationId && c.registered) &&
        delivery.conversationId !== loadingConversation
      ) {
        fail(`delivered to unregistered ${delivery.conversationId}`);
      }
    }
    if (expectDeliveryTo !== undefined) {
      const expected = expectDeliveryTo === null ? [] : [expectDeliveryTo];
      const got = newDeliveries.map((d) => d.conversationId);
      if (JSON.stringify(got) !== JSON.stringify(expected)) {
        fail(
          `step ${step} action ${action}: delivered to ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`
        );
      }
    }
    // (1, router side): a forwarded child tool event always nests under its launch or own call.
    const forwardedEvent = lastEvent as NormalizedEvent | null;
    if (childToolEvent && forwardedEvent) {
      const parent = 'parentToolCallId' in forwardedEvent ? forwardedEvent.parentToolCallId : null;
      if (parent === null) fail('forwarded a child tool event without a parent');
      const own = ownBefore ?? childToolEvent.ownCalls;
      if (parent !== childToolEvent.launchCall && !own.has(parent!)) {
        fail(`child event nested under ${parent}, not the launch or an own call`);
      }
    }
    // (3): Stop cancels due later only for runs at or below the mark, once per run.
    if (action !== 6) countCancels(0, dueBefore, []);
    for (const entry of due.slice(dueBefore)) {
      const child = children.find((c) => c.id === entry.childSessionId)!;
      const owner = ownerOf(child);
      if (!owner?.registered) fail('cancel due for a torn-down child');
      const run = child.runCall === null ? undefined : owner!.callNumbers.get(child.runCall);
      void run;
      const runNumber = child.runCall === null ? undefined : owner!.callNumbers.get(child.runCall);
      if (runNumber === undefined || runNumber > owner!.maxMark) {
        fail(`cancel due for run ${runNumber} above mark ${owner!.maxMark}`);
      }
    }
    for (const child of children) {
      if (child.cancelsThisRun > 1)
        fail(`child ${child.id} cancelled ${child.cancelsThisRun} times in one run`);
    }
    // A covered run linked after the Stop was due in this step.
    const dueNow = due.slice(dueBefore).map((entry) => entry.childSessionId);
    for (const id of expectDue) {
      if (!dueNow.includes(id))
        fail(`step ${step}: run of ${id} covered by a Stop was not cancelled`);
    }
    // Idle resets the claim, matching the router.
    for (const child of children) if (!child.active) child.cancelsThisRun = 0;
  }
}

describe('SessionRouter under random interleavings', () => {
  it(`keeps child routing and Stop limits for ${SEEDS} seeds`, () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEEDS && failures.length < 5; seed++) {
      try {
        runSeed(seed);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    expect(failures).toEqual([]);
  }, 0);
});

function notification(sessionId: string, sessionUpdate: string): SessionNotification {
  return { sessionId, update: { sessionUpdate } as SessionNotification['update'] };
}

function announcement(
  parentSessionId: string,
  childSessionId: string,
  state: 'running' | 'idle' | 'requires_action'
): SessionNotification {
  return {
    sessionId: parentSessionId,
    update: {
      sessionUpdate: 'subagent_update',
      sessionId: childSessionId,
      state: { state },
    } as SessionNotification['update'],
  };
}

function message(childSessionId: string, messageId: string, sender: string): SessionNotification {
  return {
    sessionId: childSessionId,
    update: {
      sessionUpdate: 'session_message',
      messageId,
      senderSessionId: sender,
      recipientSessionId: childSessionId,
      content: [{ type: 'text', text: 'prompt' }],
    } as unknown as SessionNotification['update'],
  };
}

function permission(sessionId: string) {
  return {
    sessionId,
    toolCall: { toolCallId: 'tool-1' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }],
  };
}
