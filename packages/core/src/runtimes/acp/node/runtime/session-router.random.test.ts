import type { SessionNotification } from '@agentclientprotocol/sdk';
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import type { AcpConnectionContext } from '#runtimes/acp/node/connection/source';
import {
  SessionRouter,
  type ChildStopClaim,
  type PendingNewSession,
  type SessionRouteTarget,
} from './session-router';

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

const SEEDS = Number(process.env.ACP_RANDOM_SEEDS ?? 10000);
const STEPS = 70;
const OWNERS = ['claude:/repo:1', 'claude:/repo:2'] as const;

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

/** A run as the agent sees it: started by a parent call, ended by `idle` or a newer call. */
interface TruthRun {
  id: number;
  call: string;
  callNumber: number;
  ended: boolean;
  /** Steps of the run not delivered yet: its `running` update and its link. */
  pending: ('running' | 'link')[];
  cancels: number;
}

interface ModelChild {
  id: string;
  conversation: string;
  ownerIndex: number;
  root: string;
  /** Bound to its conversation (announced, and the conversation not torn down since). */
  bound: boolean;
  runs: TruthRun[];
  ownCalls: Set<string>;
}

interface ModelConversation {
  id: string;
  ownerIndex: number;
  root: string;
  registered: boolean;
  callNumbers: Map<string, number>;
  nextCall: number;
  /** Marks of the Stops pressed since the conversation was (re)opened. */
  stops: number[];
  /** Ids of this conversation's children retired by a teardown. */
  retired: string[];
}

/**
 * Drives the router through a random interleaving and checks, after every event:
 * - deliveries reach only the child's owner and never a torn-down conversation;
 * - a conversation's own child is never rejected after a reopen, on either process owner;
 * - each run of a child receives at most one cancel, however its `running` update and its
 *   link are ordered around Stops (cancels are attributed to the run current when sent);
 * - a run whose call existed at a Stop is cancelled once its `running` update and link have
 *   both arrived;
 * - (#3602) a root update reaches a conversation only on a session id that conversation was
 *   given by its own registration, load or claimed `session/new`: an unknown id is never
 *   adopted, not even by a loading conversation. Updates on a pending new session are held and
 *   reach the claiming conversation in order; the other held ones are dropped.
 */
function runSeed(seed: number): void {
  const r = rng(seed);
  const deliveries: {
    conversationId: string;
    event: NormalizedEvent | null;
    rootSessionId?: string;
  }[] = [];
  const due: ChildStopClaim[] = [];
  const target: SessionRouteTarget = {
    onSessionUpdate: (conversationId, _c, params, event) => {
      deliveries.push({ conversationId, event, rootSessionId: params.sessionId });
    },
    onPermissionRequest: async (conversationId) => {
      deliveries.push({ conversationId, event: null });
      return { outcome: { outcome: 'cancelled' } };
    },
    onCreateTerminal: async (conversationId) => {
      deliveries.push({ conversationId, event: null });
      return { terminalId: 't' };
    },
    onChildSessionUpdate: (conversationId, _childSessionId, _c, _p, event) => {
      deliveries.push({ conversationId, event });
    },
    onChildStopDue: (_conversationId, _c, claim) => {
      due.push(claim);
    },
  };
  const router = new SessionRouter(target, noopLogger);
  const conns = [connection(1), connection(2)];
  const owners: string[] = [...OWNERS];
  /** The process that loads and new sessions run on; replaced when a request hangs. */
  let setup = 0;
  const liveOwners = [0, 1];
  /** Replaced processes, with the session ids their unfinished requests may still send on. */
  const dead: { index: number; ids: string[] }[] = [];
  /** Sessions whose load was cut off by a replacement: a Retry loads them again. */
  const retryNames: string[] = [];
  const conversations: ModelConversation[] = ['conv-a', 'conv-b'].map((id) => ({
    id,
    ownerIndex: 0,
    root: `root-${id}`,
    registered: true,
    callNumbers: new Map(),
    nextCall: 0,
    stops: [],
    retired: [],
  }));
  for (const conv of conversations) router.register(owners[0]!, conv.root, conv.id);
  /** Every root session id each conversation was given; a root delivery must name one. */
  const ownIds = new Map<string, Set<string>>();
  const own = (conversationId: string, sessionId: string) => {
    if (!ownIds.has(conversationId)) ownIds.set(conversationId, new Set());
    ownIds.get(conversationId)!.add(sessionId);
  };
  for (const conv of conversations) own(conv.id, conv.root);
  let pendingNew: { handle: PendingNewSession; id: string; held: string[] } | null = null;
  const children: ModelChild[] = [];
  let ids = 0;
  let runIds = 0;
  let loading: {
    end: () => readonly string[];
    conversation: string;
    name: string;
    /** Unknown ids sent during the load: what `end` must report (ACP replays on `name`). */
    strays: Set<string>;
    /** Something arrived on the requested id: then strays are extras, not a failed load. */
    replayed: boolean;
  } | null = null;
  /** Sessions of aborted `session/new`s that the agent answered late. */
  const abandonedIds: { id: string; index: number }[] = [];

  const fail = (message: string): never => {
    throw new Error(`seed ${seed}: ${message}`);
  };
  const convOf = (child: ModelChild) => conversations.find((c) => c.id === child.conversation)!;
  const currentRun = (child: ModelChild) => child.runs.at(-1);
  const send = (conv: ModelConversation, params: SessionNotification, event: NormalizedEvent) =>
    router.onSessionUpdate(conns[conv.ownerIndex]!, params, event);

  const parentCall = (conv: ModelConversation, kind: 'subagent' | 'tool_call') => {
    const callId = `call-${ids++}`;
    send(
      conv,
      notification(conv.root, 'tool_call'),
      kind === 'subagent'
        ? {
            kind: 'subagent',
            toolCallId: callId,
            title: 'Agent',
            status: 'pending',
            parentToolCallId: null,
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
          }
    );
    conv.callNumbers.set(callId, conv.nextCall++);
    return callId;
  };

  /** Attributes a cancel to the child's current run; a run takes at most one. */
  const attribute = (step: number, childSessionId: string) => {
    const child = children.find((c) => c.id === childSessionId && c.bound);
    if (!child) return fail(`step ${step}: cancel for ${childSessionId}, which is not bound`);
    const run = currentRun(child);
    if (!run || run.ended) return fail(`step ${step}: cancel for ${childSessionId} with no run`);
    run.cancels++;
    if (run.cancels > 1)
      fail(`step ${step}: run ${run.id} of ${child.id} got ${run.cancels} cancels`);
  };

  const announceChild = (conv: ModelConversation, childId: string) => {
    const call = parentCall(conv, 'subagent');
    const run: TruthRun = {
      id: runIds++,
      call,
      callNumber: conv.callNumbers.get(call)!,
      ended: false,
      pending: [],
      cancels: 0,
    };
    let child = children.find((c) => c.id === childId);
    if (child) {
      child.bound = true;
      child.ownerIndex = conv.ownerIndex;
      child.root = conv.root;
      child.runs.push(run);
      child.ownCalls = new Set();
    } else {
      child = {
        id: childId,
        conversation: conv.id,
        ownerIndex: conv.ownerIndex,
        root: conv.root,
        bound: true,
        runs: [run],
        ownCalls: new Set(),
      };
      children.push(child);
    }
    send(conv, announcement(conv.root, childId, 'running'), { kind: 'ignored' });
    send(conv, message(childId, call, conv.root), { kind: 'ignored' });
    return child;
  };

  for (let step = 0; step < STEPS; step++) {
    const deliveredBefore = deliveries.length;
    const dueBefore = due.length;
    const conv = r.pick(conversations);
    const bound = children.filter((c) => c.bound && convOf(c).registered);
    const action = r.int(16);
    let want: { conversation: string | null } | null = null;

    if (action === 0 && conv.registered) {
      parentCall(conv, r.chance(0.5) ? 'subagent' : 'tool_call');
      want = { conversation: conv.id };
    } else if (action === 1 && conv.registered) {
      // A new child, or (after a reopen) one of this conversation's retired children again.
      const reuse = conv.retired.length > 0 && r.chance(0.6);
      const childId = reuse
        ? conv.retired.splice(r.int(conv.retired.length), 1)[0]!
        : `child-${ids++}`;
      announceChild(conv, childId);
      if (!router.activeChildSessionIds(owners[conv.ownerIndex]!, conv.id).includes(childId)) {
        fail(`step ${step}: ${conv.id} could not take back its own child ${childId}`);
      }
    } else if ((action === 2 || action === 3) && children.length > 0) {
      // A child tool event with a good, missing or wrong parent.
      const child = r.pick(children);
      const toolCallId =
        child.ownCalls.size > 0 && r.chance(0.3) ? r.pick([...child.ownCalls]) : `c-${ids++}`;
      const parent = r.pick([
        null,
        currentRun(child)?.call ?? null,
        child.ownCalls.size > 0 ? r.pick([...child.ownCalls]) : null,
        `wrong-${ids++}`,
      ]);
      router.onSessionUpdate(conns[child.ownerIndex]!, notification(child.id, 'tool_call'), {
        kind: 'tool_call',
        toolCallId,
        title: 'Run',
        toolKind: null,
        status: 'pending',
        parentToolCallId: parent,
        diffs: [],
        locations: [],
      });
      const live = child.bound && convOf(child).registered;
      want = { conversation: live ? child.conversation : null };
    } else if (action === 4 && bound.length > 0) {
      // A child's run ends.
      const child = r.pick(bound);
      const run = currentRun(child);
      if (run && !run.ended && run.pending.length === 0) {
        send(convOf(child), announcement(child.root, child.id, 'idle'), { kind: 'ignored' });
        run.ended = true;
      }
    } else if (action === 5 && bound.length > 0) {
      // A resume (idle child) or a steer (running child): a new parent call starts a new run.
      // Its `running` update (resume only) and its link arrive in later steps, in either order.
      const child = r.pick(bound);
      const run = currentRun(child);
      if (run && run.pending.length === 0) {
        const c = convOf(child);
        const call = parentCall(c, 'tool_call');
        const pending: ('running' | 'link')[] = run.ended
          ? r.chance(0.5)
            ? ['running', 'link']
            : ['link', 'running']
          : ['link'];
        run.ended = true;
        child.runs.push({
          id: runIds++,
          call,
          callNumber: c.callNumbers.get(call)!,
          ended: false,
          pending,
          cancels: 0,
        });
      }
    } else if (action === 6) {
      // The next step of a pending resume or steer arrives.
      const waiting = bound.filter((c) => (currentRun(c)?.pending.length ?? 0) > 0);
      if (waiting.length > 0) {
        const child = r.pick(waiting);
        const run = currentRun(child)!;
        const next = run.pending.shift()!;
        if (next === 'running') {
          send(convOf(child), announcement(child.root, child.id, 'running'), { kind: 'ignored' });
        } else {
          send(convOf(child), message(child.id, run.call, child.root), { kind: 'ignored' });
        }
      }
    } else if (action === 7 && conv.registered) {
      // Stop.
      conv.stops.push(conv.nextCall - 1);
      for (const claim of router.requestStop(owners[conv.ownerIndex]!, conv.id)) {
        const child = children.find((c) => c.id === claim.childSessionId && c.bound);
        if (!child || child.conversation !== conv.id) {
          fail(`step ${step}: Stop of ${conv.id} claimed ${claim.childSessionId}`);
        }
        attribute(step, claim.childSessionId);
      }
    } else if (action === 8 && children.length > 0) {
      // A permission request, sometimes forged from the other connection.
      const child = r.pick(children);
      const forged = r.chance(0.3);
      const conn = conns[forged ? (child.ownerIndex + 1) % conns.length : child.ownerIndex]!;
      void router.onPermissionRequest(conn, permission(child.id));
      const live = child.bound && convOf(child).registered;
      const run = currentRun(child);
      // While a new run's link is pending the router still sees the previous run; the adapter
      // sends that link before the child's own traffic, so no request comes in between.
      const linkPending = run?.pending.includes('link') ?? false;
      if (forged || !live) want = { conversation: null };
      else if (!linkPending && (!run || run.cancels === 0))
        want = { conversation: child.conversation };
    } else if (action === 9 && !loading && r.chance(0.5)) {
      // Another conversation loads on owner 1, sometimes naming a child id.
      // A Retry loads a session whose load a replacement cut off.
      const name =
        retryNames.length > 0 && r.chance(0.3)
          ? r.pick(retryNames)
          : children.length > 0 && r.chance(0.5)
            ? r.pick(children).id
            : `loaded-${ids++}`;
      loading = refusedIfChild(() => ({
        end: router.beginLoad(owners[setup]!, name, 'conv-loading'),
        conversation: 'conv-loading',
        name,
        strays: new Set<string>(),
        replayed: false,
      }));
      if (loading) own('conv-loading', name);
    } else if (action === 9 && loading) {
      const reported = [...loading.end()].sort();
      const expected = loading.replayed ? [] : [...loading.strays].sort();
      if (JSON.stringify(reported) !== JSON.stringify(expected)) {
        fail(
          `step ${step}: load reported ${JSON.stringify(reported)}, expected ${JSON.stringify(expected)}`
        );
      }
      router.unregister(owners[setup]!, 'conv-loading');
      loading = null;
    } else if (action === 10 && conv.registered && r.chance(0.4)) {
      // Teardown while the shared process stays alive.
      router.unregister(owners[conv.ownerIndex]!, conv.id);
      conv.registered = false;
      for (const child of children) {
        if (child.conversation !== conv.id || !child.bound) continue;
        child.bound = false;
        for (const run of child.runs) run.ended = true;
        conv.retired.push(child.id);
      }
    } else if (action === 11 && !conv.registered) {
      // Reopen, on the same or the other process owner.
      conv.ownerIndex = r.pick(liveOwners);
      conv.root = `root-${conv.id}-${ids++}`;
      conv.callNumbers = new Map();
      conv.nextCall = 0;
      conv.stops = [];
      router.register(owners[conv.ownerIndex]!, conv.root, conv.id);
      own(conv.id, conv.root);
      conv.registered = true;
    } else if (action === 12 && loading && r.chance(0.5)) {
      // A load replays on the requested id: it reaches the loading conversation.
      router.onSessionUpdate(conns[setup]!, notification(loading.name, 'replay'), {
        kind: 'ignored',
      });
      loading.replayed = true;
      want = { conversation: loading.conversation };
    } else if (action === 12 || action === 13) {
      // An update on a session nobody owns (another chat's new session before its response
      // was processed, a stray id): never delivered now; held while a new session is pending.
      // Or late traffic on an aborted request's session: dropped, never a load's stray.
      // It comes from the process that ran the aborted request, which may since be replaced.
      const late = abandonedIds.length > 0 && r.chance(0.3) ? r.pick(abandonedIds) : null;
      const id = late ? late.id : pendingNew && r.chance(0.6) ? pendingNew.id : `unknown-${ids++}`;
      router.onSessionUpdate(conns[late ? late.index : setup]!, notification(id, 'early'), {
        kind: 'ignored',
      });
      if (pendingNew && !late) pendingNew.held.push(id);
      else if (loading && !late) loading.strays.add(id);
      want = { conversation: null };
    } else if (action === 14 && !pendingNew) {
      pendingNew = { handle: router.beginNew(owners[setup]!), id: `new-${ids++}`, held: [] };
    } else if (action === 14 && pendingNew) {
      // The response is processed: the id is claimed for a new conversation (sometimes the
      // agent names a child's id, which is refused), or the request failed.
      const outcome = r.int(3);
      if (outcome === 0) {
        // Aborted or failed; the agent may still answer late, naming the session it made.
        pendingNew.handle.end();
        if (r.chance(0.5)) {
          router.abandon(owners[setup]!, pendingNew.id);
          abandonedIds.push({ id: pendingNew.id, index: setup });
        }
        want = { conversation: null };
      } else {
        const named =
          outcome === 2 && children.some((c) => c.bound)
            ? r.pick(children.filter((c) => c.bound)).id
            : pendingNew.id;
        const convId = `conv-${pendingNew.id}`;
        const claimed = pendingNew.handle.claim(named, convId);
        const isChild = named !== pendingNew.id;
        if (claimed === isChild) fail(`step ${step}: claim of ${named} returned ${claimed}`);
        const added = deliveries.slice(deliveredBefore);
        const expected = claimed ? pendingNew.held.filter((id) => id === named) : [];
        if (
          added.some((d) => d.conversationId !== convId) ||
          JSON.stringify(added.map((d) => d.rootSessionId)) !== JSON.stringify(expected)
        ) {
          fail(`step ${step}: claim of ${named} delivered ${JSON.stringify(added)}`);
        }
        if (claimed) {
          own(convId, named);
          conversations.push({
            id: convId,
            ownerIndex: setup,
            root: named,
            registered: true,
            callNumbers: new Map(),
            nextCall: 0,
            stops: [],
            retired: [],
          });
        }
      }
      pendingNew = null;
    } else if (action === 15 && (loading || pendingNew) && r.chance(0.3)) {
      // A load or new session hangs: its agent process is replaced (all of its routes go), and
      // setup continues on a new process. The old process may still send on what it ran.
      const index = setup;
      router.invalidate(owners[index]!);
      const deadIds = [loading?.name, pendingNew?.id].filter((id): id is string => !!id);
      if (loading) retryNames.push(loading.name);
      loading = null;
      pendingNew = null;
      for (const c of conversations) {
        if (c.ownerIndex !== index) continue;
        c.registered = false;
        deadIds.push(c.root);
      }
      for (let i = children.length - 1; i >= 0; i--) {
        if (children[i]!.ownerIndex === index) children.splice(i, 1);
      }
      dead.push({ index, ids: deadIds });
      const generation = conns.length + 1;
      conns.push(connection(generation));
      owners.push(`claude:/repo:${generation}`);
      setup = conns.length - 1;
      liveOwners.splice(liveOwners.indexOf(index), 1, setup);
    } else if (action === 15 && dead.length > 0) {
      // Late traffic from a replaced process (a Retry of the same session may be loading on the
      // new one): it reaches nobody, is held by no new session and fails no load.
      const gone = r.pick(dead);
      const id = gone.ids.length > 0 && r.chance(0.7) ? r.pick(gone.ids) : `unknown-${ids++}`;
      router.onSessionUpdate(conns[gone.index]!, notification(id, 'late'), { kind: 'ignored' });
      want = { conversation: null };
    }

    // Deliveries reach registered conversations, and the expected one.
    const added = deliveries.slice(deliveredBefore);
    for (const delivery of added) {
      const known =
        conversations.some((c) => c.id === delivery.conversationId && c.registered) ||
        delivery.conversationId === loading?.conversation;
      if (!known) fail(`step ${step}: delivered to unregistered ${delivery.conversationId}`);
    }
    if (want) {
      const got = added.map((d) => d.conversationId);
      const expected = want.conversation === null ? [] : [want.conversation];
      if (JSON.stringify(got) !== JSON.stringify(expected)) {
        fail(
          `step ${step} action ${action}: delivered to ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`
        );
      }
    }
    // A root update reaches a conversation only on one of its own session ids.
    for (const delivery of added) {
      if (delivery.rootSessionId === undefined) continue;
      if (!ownIds.get(delivery.conversationId)?.has(delivery.rootSessionId)) {
        fail(
          `step ${step}: ${delivery.conversationId} got an update on ${delivery.rootSessionId}, not one of its sessions`
        );
      }
    }
    // Cancels sent later are attributed to the run current when they are sent.
    for (const claim of due.slice(dueBefore)) attribute(step, claim.childSessionId);
    // A fully delivered run whose call existed at a Stop is cancelled.
    for (const child of children) {
      if (!child.bound || !convOf(child).registered) continue;
      const run = currentRun(child);
      if (!run || run.ended || run.pending.length > 0 || run.cancels > 0) continue;
      if (convOf(child).stops.some((mark) => run.callNumber <= mark)) {
        fail(
          `step ${step}: run ${run.id} of ${child.id} (call ${run.callNumber}) was never cancelled`
        );
      }
    }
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

/** A load that names a child session is refused; the child stays with its conversation. */
function refusedIfChild<T>(load: () => T): T | null {
  try {
    return load();
  } catch (error) {
    if (error instanceof Error && error.message.includes('belongs to a subagent')) return null;
    throw error;
  }
}
