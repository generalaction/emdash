import type {
  CreateTerminalRequest,
  RequestPermissionRequest,
  SessionNotification,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import { isOk } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import { FakeAcpAgent, makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import type { AcpConnectionContext } from '#runtimes/acp/node/connection/source';
import { AcpRuntime } from './runtime';
import { SessionRouter, type SessionRouteTarget } from './session-router';

/** Independent PRNG (xorshift32). */
function xorshift32(seed: number) {
  let x = seed | 0 || 0x9e3779b9;
  const u32 = () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 0;
  };
  return {
    int: (n: number) => u32() % n,
    bool: (p = 0.5) => u32() / 0x100000000 < p,
    pick: <T>(arr: readonly T[]): T => arr[u32() % arr.length]!,
  };
}

function makeConn(generation: number): AcpConnectionContext {
  return {
    key: 'claude:/repo',
    generation,
    providerId: 'claude',
    cwd: '/repo',
    env: {},
    normalize: vi.fn(),
  };
}

function subagentUpdate(
  parentSessionId: string,
  childSessionId: string,
  state?: { state: 'running' | 'requires_action' | 'idle'; stopReason?: string }
): SessionNotification {
  return {
    sessionId: parentSessionId,
    update: {
      sessionUpdate: 'subagent_update',
      sessionId: childSessionId,
      ...(state ? { state } : {}),
    } as SessionNotification['update'],
  };
}

function sessionMsg(
  childSessionId: string,
  messageId: string,
  senderSessionId: string
): SessionNotification {
  return {
    sessionId: childSessionId,
    update: {
      sessionUpdate: 'session_message',
      messageId,
      senderSessionId,
      recipientSessionId: childSessionId,
      content: [{ type: 'text', text: 'prompt' }],
    } as SessionNotification['update'],
  };
}

function toolNotif(
  sessionId: string,
  kind: 'tool_call' | 'tool_call_update',
  toolCallId: string
): SessionNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: kind,
      toolCallId,
      title: 'Bash',
      status: 'in_progress',
    } as SessionNotification['update'],
  };
}

/**
 * Independent randomized router checker (5,000 seeds).
 * Explicitly exercises:
 * - multiple conversations on same processOwner
 * - SendMessage resume where `subagent_update(running)` arrives BEFORE `session_message`
 * - mid-run SendMessage steering
 * - suspend + reopen of a conversation reusing its persisted child agentId (optional toggle)
 * - concurrent beginLoad (including colliding child ids)
 * - Stop before/between/after announcements & links, plus failed cancels
 * - forged ids from another generation
 */
function runIndependentRouterSeed(
  seed: number,
  options: { includeResumeBeforeLink: boolean; includeReopenSameChildId: boolean }
): string | null {
  const r = xorshift32(seed);
  const owner = 'claude:/repo:1';
  const conn = makeConn(1);
  const foreignConn = makeConn(2);

  const deliveredUpdates: Array<{ conv: string; sessionId: string; event: NormalizedEvent }> = [];
  const deliveredPerms: Array<{ conv: string; sessionId: string }> = [];
  const deliveredTerms: Array<{ conv: string; sessionId: string }> = [];
  const stopDueEvents: Array<{ conv: string; childId: string }> = [];

  const target: SessionRouteTarget = {
    onSessionUpdate: (conv, _c, params, event) => {
      deliveredUpdates.push({ conv, sessionId: params.sessionId, event });
    },
    onPermissionRequest: async (conv, _c, params) => {
      deliveredPerms.push({ conv, sessionId: params.sessionId });
      return { outcome: { outcome: 'selected', optionId: 'allow' } };
    },
    onCreateTerminal: async (conv, _c, params) => {
      deliveredTerms.push({ conv, sessionId: params.sessionId });
      return { terminalId: 'term' };
    },
    onChildSessionUpdate: (conv, _childSessionId, _c, params, event) => {
      deliveredUpdates.push({ conv, sessionId: params.sessionId, event });
    },
    onChildStopDue: (conv, _c, claim) => {
      const childId = claim.childSessionId;
      stopDueEvents.push({ conv, childId });
    },
  };

  const router = new SessionRouter(target, noopLogger);

  interface ConvState {
    id: string;
    rootId: string;
    alive: boolean;
    nextCallNo: number;
    callNo: Map<string, number>;
    stopMark: number;
    retiredChildIds: string[];
  }

  interface ChildState {
    id: string;
    ownerConv: string;
    parentRoot: string;
    alive: boolean;
    active: boolean;
    /** Number of cancels emitted for the child's current active run (reset on idle or new run above stopMark). */
    cancelsInActiveRun: number;
    /** Call number that started the current active run (if known yet). */
    runCallNo: number | null;
    linkedLaunch: boolean;
    /** Pending SendMessage callId whose running state was announced before session_message. */
    pendingResumeCallId: string | null;
  }

  const convs: ConvState[] = [
    {
      id: 'A',
      rootId: 'root-A',
      alive: true,
      nextCallNo: 0,
      callNo: new Map(),
      stopMark: -1,
      retiredChildIds: [],
    },
    {
      id: 'B',
      rootId: 'root-B',
      alive: true,
      nextCallNo: 0,
      callNo: new Map(),
      stopMark: -1,
      retiredChildIds: [],
    },
  ];
  for (const c of convs) router.register(owner, c.rootId, c.id);

  const children: ChildState[] = [];
  const unannouncedLaunches: Array<{
    convId: string;
    rootId: string;
    callId: string;
    callNo: number;
  }> = [];
  let seq = 0;
  let activeLoad: { convId: string; end: () => void } | null = null;

  const getConv = (id: string) => convs.find((c) => c.id === id)!;

  for (let step = 0; step < 50; step++) {
    const updBefore = deliveredUpdates.length;
    const permBefore = deliveredPerms.length;
    const termBefore = deliveredTerms.length;
    const dueBefore = stopDueEvents.length;

    const c = r.pick(convs);
    const op = r.int(12);

    if (op === 0 && c.alive) {
      // Parent emits Agent call
      const callId = `ag-${seq++}`;
      const callNo = c.nextCallNo++;
      c.callNo.set(callId, callNo);
      router.onSessionUpdate(conn, toolNotif(c.rootId, 'tool_call', callId), {
        kind: 'subagent',
        toolCallId: callId,
        title: 'Agent',
        status: 'pending',
        parentToolCallId: null,
      });
      unannouncedLaunches.push({ convId: c.id, rootId: c.rootId, callId, callNo });
    } else if (op === 1 && c.alive) {
      // Announce a child for an unannounced launch (or reopen a retired child id if enabled)
      const candidates = unannouncedLaunches.filter(
        (u) => u.convId === c.id && u.rootId === c.rootId
      );
      if (candidates.length > 0) {
        const launch = r.pick(candidates);
        unannouncedLaunches.splice(unannouncedLaunches.indexOf(launch), 1);
        const reuseRetired =
          options.includeReopenSameChildId && c.retiredChildIds.length > 0 && r.bool(0.4);
        const childId = reuseRetired ? c.retiredChildIds.shift()! : `ch-${seq++}`;

        router.onSessionUpdate(conn, subagentUpdate(c.rootId, childId, { state: 'running' }), {
          kind: 'ignored',
        });
        const ch: ChildState = {
          id: childId,
          ownerConv: c.id,
          parentRoot: c.rootId,
          alive: true,
          active: true,
          cancelsInActiveRun: 0,
          runCallNo: launch.callNo,
          linkedLaunch: true,
          pendingResumeCallId: null,
        };
        // A re-announced id is the same child again: its retired entry is superseded.
        for (let i = children.length - 1; i >= 0; i--) {
          if (children[i]!.id === childId && !children[i]!.alive) children.splice(i, 1);
        }
        children.push(ch);

        // Link via session_message
        router.onSessionUpdate(conn, sessionMsg(childId, launch.callId, c.rootId), {
          kind: 'ignored',
        });

        const newDue = stopDueEvents.slice(dueBefore);
        if (reuseRetired) {
          // Verify the reopened child actually bound!
          if (!router.activeChildSessionIds(owner, c.id).includes(childId)) {
            return `seed ${seed} step ${step}: reopened conv ${c.id} could not rebind its own retired child ${childId}`;
          }
        }
        for (const d of newDue) {
          if (d.conv !== c.id || d.childId !== childId) {
            return `seed ${seed} step ${step}: wrong stopDue target ${JSON.stringify(d)}`;
          }
          if (launch.callNo > c.stopMark) {
            return `seed ${seed} step ${step}: cancelled child ${childId} launched above stopMark (${launch.callNo} > ${c.stopMark})`;
          }
          ch.cancelsInActiveRun++;
        }
        if (launch.callNo <= c.stopMark && ch.cancelsInActiveRun !== 1) {
          return `seed ${seed} step ${step}: child ${childId} at/below stopMark (${launch.callNo} <= ${c.stopMark}) got ${ch.cancelsInActiveRun} cancels`;
        }
      }
    } else if (op === 2 && c.alive) {
      // Stop pressed on conv c
      c.stopMark = c.nextCallNo - 1;
      const claimed = router.requestStop(owner, c.id).map((claim) => claim.childSessionId);
      const seenInClaim = new Set<string>();
      for (const cid of claimed) {
        if (seenInClaim.has(cid)) {
          return `seed ${seed} step ${step}: duplicate claim for ${cid}`;
        }
        seenInClaim.add(cid);
        const ch = children.find((x) => x.id === cid && x.alive);
        if (!ch || ch.ownerConv !== c.id) {
          return `seed ${seed} step ${step}: Stop on ${c.id} claimed non-owned/dead child ${cid}`;
        }
        if (!ch.active) {
          return `seed ${seed} step ${step}: Stop on ${c.id} claimed idle child ${cid}`;
        }
        ch.cancelsInActiveRun++;
        if (ch.cancelsInActiveRun > 1) {
          return `seed ${seed} step ${step}: child ${cid} cancelled ${ch.cancelsInActiveRun} times in same active run`;
        }
      }
      // Every live active child of c must now have exactly 1 cancel in this run.
      for (const ch of children) {
        if (ch.alive && ch.ownerConv === c.id && ch.active && ch.cancelsInActiveRun !== 1) {
          return `seed ${seed} step ${step}: active child ${ch.id} has ${ch.cancelsInActiveRun} cancels after Stop`;
        }
      }
    } else if (op === 3) {
      // Child tool event (valid, parentless, forged parent, or nested subagent)
      const ch = children.length > 0 ? r.pick(children) : null;
      if (ch) {
        const useForeign = r.bool(0.15);
        const evKind = r.int(4);
        const ev: NormalizedEvent =
          evKind === 0
            ? {
                kind: 'tool_call',
                toolCallId: `ct-${seq++}`,
                title: 'Run',
                toolKind: 'execute',
                status: 'pending',
                parentToolCallId: null,
                diffs: [],
                locations: [],
              }
            : evKind === 1
              ? {
                  kind: 'tool_update',
                  toolCallId: `ct-${seq++}`,
                  status: 'completed',
                  parentToolCallId: null,
                }
              : evKind === 2
                ? {
                    kind: 'subagent',
                    toolCallId: `sub-${seq++}`,
                    title: 'Nested',
                    status: 'in_progress',
                    parentToolCallId: 'anything',
                    background: true,
                    agentId: `grand-${seq}`,
                  }
                : { kind: 'usage', usage: { contextSize: 100, contextUsed: 50, cost: null } };

        const rawKind =
          evKind === 3 ? 'usage_update' : evKind === 1 ? 'tool_call_update' : 'tool_call';
        router.onSessionUpdate(
          useForeign ? foreignConn : conn,
          {
            sessionId: ch.id,
            update: {
              sessionUpdate: rawKind,
              toolCallId: 'toolCallId' in ev ? ev.toolCallId : undefined,
            } as SessionUpdate,
          },
          ev
        );

        for (const d of deliveredUpdates.slice(updBefore)) {
          if (useForeign) {
            return `seed ${seed} step ${step}: foreign connection delivered update for ${ch.id}`;
          }
          if (!ch.alive) {
            return `seed ${seed} step ${step}: dead/retired child ${ch.id} delivered update to ${d.conv}`;
          }
          if (d.conv !== ch.ownerConv) {
            return `seed ${seed} step ${step}: child ${ch.id} (owner ${ch.ownerConv}) delivered update to ${d.conv}`;
          }
          // A child's updates reach its own transcript only, unchanged.
          if (d.sessionId !== ch.id) {
            return `seed ${seed} step ${step}: child ${ch.id} delivered under sessionId ${d.sessionId}`;
          }
          if (d.event !== ev) {
            return `seed ${seed} step ${step}: child ${ch.id} event changed on its way`;
          }
        }
      }
    } else if (op === 4) {
      // Child permission request or terminal create
      const ch = children.length > 0 ? r.pick(children) : null;
      if (ch) {
        const useForeign = r.bool(0.15);
        if (r.bool(0.6)) {
          const req: RequestPermissionRequest = {
            sessionId: ch.id,
            toolCall: { toolCallId: `p-${seq++}` },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          };
          void router.onPermissionRequest(useForeign ? foreignConn : conn, req);
          for (const p of deliveredPerms.slice(permBefore)) {
            if (useForeign || !ch.alive || p.conv !== ch.ownerConv) {
              return `seed ${seed} step ${step}: permission for child ${ch.id} (owner ${ch.ownerConv}, alive=${ch.alive}, foreign=${useForeign}) reached ${p.conv}`;
            }
            if (ch.cancelsInActiveRun > 0) {
              return `seed ${seed} step ${step}: permission for stopping child ${ch.id} was not cancelled`;
            }
          }
        } else {
          const req: CreateTerminalRequest = { sessionId: ch.id, command: 'echo' };
          try {
            void router.onCreateTerminal(useForeign ? foreignConn : conn, req).catch(() => {});
          } catch {
            // Expected synchronous throw when sessionId is unknown/retired/foreign.
          }
          for (const t of deliveredTerms.slice(termBefore)) {
            if (useForeign || !ch.alive || t.conv !== ch.ownerConv) {
              return `seed ${seed} step ${step}: terminal for child ${ch.id} (owner ${ch.ownerConv}, alive=${ch.alive}, foreign=${useForeign}) reached ${t.conv}`;
            }
          }
        }
      }
    } else if (op === 5) {
      // Child reports idle
      const liveActive = children.filter((x) => x.alive && x.active);
      if (liveActive.length > 0) {
        const ch = r.pick(liveActive);
        router.onSessionUpdate(
          conn,
          subagentUpdate(ch.parentRoot, ch.id, { state: 'idle', stopReason: 'end_turn' }),
          { kind: 'ignored' }
        );
        ch.active = false;
        ch.cancelsInActiveRun = 0;
        ch.pendingResumeCallId = null;
      }
    } else if (op === 6 && options.includeResumeBeforeLink) {
      // Resume an idle child via SendMessage: parent calls SendMessage, adapter emits running BEFORE session_message!
      const liveIdle = children.filter((x) => x.alive && !x.active && !x.pendingResumeCallId);
      if (liveIdle.length > 0) {
        const ch = r.pick(liveIdle);
        const ownerConv = getConv(ch.ownerConv);
        const smId = `sm-${seq++}`;
        const smNo = ownerConv.nextCallNo++;
        ownerConv.callNo.set(smId, smNo);
        router.onSessionUpdate(conn, toolNotif(ownerConv.rootId, 'tool_call', smId), {
          kind: 'tool_call',
          toolCallId: smId,
          title: 'SendMessage',
          toolKind: null,
          status: 'pending',
          parentToolCallId: null,
          diffs: [],
          locations: [],
        });
        router.onSessionUpdate(conn, subagentUpdate(ch.parentRoot, ch.id, { state: 'running' }), {
          kind: 'ignored',
        });
        ch.active = true;
        ch.cancelsInActiveRun = 0;
        ch.runCallNo = smNo;
        ch.pendingResumeCallId = smId;
      }
    } else if (op === 7 && options.includeResumeBeforeLink) {
      // Deliver the delayed session_message for a pending SendMessage resume
      const pending = children.filter((x) => x.alive && x.pendingResumeCallId !== null);
      if (pending.length > 0) {
        const ch = r.pick(pending);
        const smId = ch.pendingResumeCallId!;
        ch.pendingResumeCallId = null;
        router.onSessionUpdate(conn, sessionMsg(ch.id, smId, ch.parentRoot), { kind: 'ignored' });
        for (const d of stopDueEvents.slice(dueBefore)) {
          if (d.childId === ch.id) {
            ch.cancelsInActiveRun++;
            if (ch.cancelsInActiveRun > 1) {
              return `seed ${seed} step ${step}: resumed child ${ch.id} got ${ch.cancelsInActiveRun} cancels for the same SendMessage run ${smId}`;
            }
          }
        }
      }
    } else if (op === 8) {
      // Start or end a beginLoad (sometimes colliding with a live or retired child id!)
      if (activeLoad) {
        activeLoad.end();
        activeLoad = null;
      } else if (c.alive) {
        const targetId =
          children.length > 0 && r.bool(0.5) ? r.pick(children).id : `load-sess-${seq++}`;
        activeLoad = refusedIfChild(() => ({
          convId: c.id,
          end: router.beginLoad(owner, targetId, c.id),
        }));
      }
    } else if (op === 9) {
      // Tear down or reopen conv c
      if (c.alive) {
        if (activeLoad?.convId === c.id) {
          activeLoad.end();
          activeLoad = null;
        }
        router.unregister(owner, c.id);
        c.alive = false;
        c.callNo.clear();
        c.nextCallNo = 0;
        c.stopMark = -1;
        for (const ch of children) {
          if (ch.alive && ch.ownerConv === c.id) {
            ch.alive = false;
            ch.active = false;
            c.retiredChildIds.push(ch.id);
          }
        }
      } else {
        c.rootId = `root-${c.id}-${seq++}`;
        c.alive = true;
        router.register(owner, c.rootId, c.id);
      }
    }
  }

  if (activeLoad) activeLoad.end();
  return null;
}

describe("Router and Stop invariants under the second review's randomized scenarios", () => {
  it('Router invariants (5,000 seeds, baseline)', () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 5000; seed++) {
      const err = runIndependentRouterSeed(seed, {
        includeResumeBeforeLink: false,
        includeReopenSameChildId: false,
      });
      if (err) {
        failures.push(err);
        if (failures.length >= 5) break;
      }
    }
    expect(failures).toEqual([]);
  });

  it('Router invariants (5,000 seeds, with SendMessage resume before its link)', () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 5000; seed++) {
      const err = runIndependentRouterSeed(seed, {
        includeResumeBeforeLink: true,
        includeReopenSameChildId: false,
      });
      if (err) {
        failures.push(err);
        if (failures.length >= 5) break;
      }
    }
    expect(failures).toEqual([]);
  });

  it('Router invariants (5,000 seeds, with a reopen announcing the same child id)', () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 5000; seed++) {
      const err = runIndependentRouterSeed(seed, {
        includeResumeBeforeLink: false,
        includeReopenSameChildId: true,
      });
      if (err) {
        failures.push(err);
        if (failures.length >= 5) break;
      }
    }
    expect(failures).toEqual([]);
  });

  it('Runtime invariant (1,000 seeds): child traffic never alters parent turn/phase/queue/usage/backgroundAgentCount', async () => {
    const failures: string[] = [];
    type Meta = { parent?: string; agent?: boolean; background?: boolean; agentId?: string };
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
      return 'parentToolCallId' in event
        ? { ...event, parentToolCallId: meta.parent ?? null }
        : event;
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
    const convId = 'conv-rand-rt';
    expect(isOk(await rt.startSession(makeStartInput({ conversationId: convId }), 'resume'))).toBe(
      true
    );
    const client = agent.capturedClient!;
    const live = rt.sessionLiveModels(convId)!;

    const snap = () => {
      const s = rt.getSessionState(convId);
      return {
        lifecycle: s.lifecycle,
        isGenerating: s.isGenerating,
        agentTurnActive: s.agentTurnActive,
        backgroundAgentCount: s.backgroundAgentCount,
        queuedCount: s.queuedPrompts.length,
        usage: peek(live.states.usage),
        activeTurnId: peek(live.states.state)?.transcript?.activeTurn?.id ?? null,
      };
    };

    let activeTurn: {
      turn: ReturnType<typeof deferred<{ stopReason: 'end_turn' | 'cancelled' }>>;
      sent: Promise<unknown>;
    } | null = null;
    const childIds: string[] = [];
    let callSeq = 0;

    const r = xorshift32(424242);
    for (let step = 0; step < 1500; step++) {
      const op = r.int(8);
      if (op === 0 && !activeTurn && rt.getSessionState(convId).backgroundAgentCount === 0) {
        const turn = deferred<{ stopReason: 'end_turn' | 'cancelled' }>();
        const started = deferred<void>();
        agent.prompt.mockImplementationOnce(() => {
          started.resolve();
          return turn.promise;
        });
        const sent = rt.sendPrompt(convId, { text: `p-${step}` });
        await started.promise;
        activeTurn = { turn, sent };
      } else if (op === 1 && activeTurn) {
        const callId = `ag-${callSeq++}`;
        const childId = `ch-${callSeq++}`;
        await client.sessionUpdate({
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: callId,
            title: 'Agent',
            kind: 'think',
            status: 'pending',
            _meta: { test: { agent: true, background: r.bool(0.5), agentId: childId } },
          } as SessionUpdate,
        });
        await client.sessionUpdate(subagentUpdate('session-1', childId, { state: 'running' }));
        await client.sessionUpdate(sessionMsg(childId, callId, 'session-1'));
        childIds.push(childId);
      } else if (op === 2 && (activeTurn || rt.getSessionState(convId).backgroundAgentCount > 0)) {
        await rt.cancelTurn(convId);
      } else if (op === 3 && activeTurn) {
        const { turn, sent } = activeTurn;
        activeTurn = null;
        turn.resolve({ stopReason: r.bool(0.3) ? 'cancelled' : 'end_turn' });
        await sent;
      } else if (
        op === 4 &&
        childIds.length > 0 &&
        !activeTurn &&
        rt.getSessionState(convId).backgroundAgentCount > 0
      ) {
        // Settle a background agent via parent subagent_update
        const ch = r.pick(childIds);
        await client.sessionUpdate(
          subagentUpdate('session-1', ch, { state: 'idle', stopReason: 'end_turn' })
        );
      } else if (childIds.length > 0) {
        // Send adversarial child traffic and assert parent turn/usage/count snapshot is invariant!
        const ch = r.pick(childIds);
        const before = snap();
        const kind = r.int(6);
        if (kind === 0) {
          await client.sessionUpdate({
            sessionId: ch,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `ct-${callSeq++}`,
              title: 'Run',
              kind: 'execute',
              status: 'pending',
              _meta: { test: {} },
            } as SessionUpdate,
          });
        } else if (kind === 1) {
          await client.sessionUpdate({
            sessionId: ch,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `sub-${callSeq++}`,
              title: 'Nested',
              kind: 'think',
              status: 'in_progress',
              _meta: { test: { agent: true, background: true, agentId: `g-${callSeq}` } },
            } as SessionUpdate,
          });
        } else if (kind === 2) {
          await client.sessionUpdate({
            sessionId: ch,
            update: {
              sessionUpdate: 'usage_update',
              used: 999,
              size: 1000,
            } as SessionUpdate,
          });
        } else if (kind === 3) {
          await client.sessionUpdate({
            sessionId: ch,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'child text' },
            } as SessionUpdate,
          });
        } else if (kind === 4) {
          await client.sessionUpdate({
            sessionId: ch,
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: `grand-${callSeq++}`,
              state: { state: 'idle', stopReason: 'end_turn' },
            } as SessionUpdate,
          });
        } else {
          await client.sessionUpdate({
            sessionId: ch,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: `ct-u-${callSeq++}`,
              status: 'completed',
              _meta: { test: {} },
            } as SessionUpdate,
          });
        }
        const after = snap();
        if (JSON.stringify(after) !== JSON.stringify(before)) {
          failures.push(
            `step ${step} kind=${kind} child=${ch}: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`
          );
          if (failures.length >= 5) break;
        }
      }
    }

    if (activeTurn) {
      activeTurn.turn.resolve({ stopReason: 'end_turn' });
      await activeTurn.sent;
    }
    await rt.dispose();
    expect(failures).toEqual([]);
  });
});

/** A load that names a child session is refused; the child stays with its conversation. */
function refusedIfChild<T>(load: () => T): T | null {
  try {
    return load();
  } catch (error) {
    if (error instanceof Error && error.message.includes('belongs to a subagent')) return null;
    throw error;
  }
}
