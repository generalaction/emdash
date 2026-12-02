import type { SessionNotification, SessionUpdate } from '@agentclientprotocol/sdk';
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import { decodeSessionUpdate } from '#runtimes/acp/api/reducer/decode';
import { AcpTranscriptParser } from '#runtimes/acp/api/reducer/parser';
import { SubagentTranscripts } from '#runtimes/acp/api/reducer/subagent-transcripts';
import type { AcpConnectionContext } from '#runtimes/acp/node/connection/source';
import { routeOwnerId, SessionRouter } from './session-router';

const LIMIT = 4;
const ROOT = 'root';
const CONVERSATION = 'conversation';
const connection: AcpConnectionContext = {
  key: 'claude:/repo',
  generation: 1,
  providerId: 'claude',
  cwd: '/repo',
  env: {},
  normalize: vi.fn(),
};
const owner = routeOwnerId(connection.key, connection.generation);

function run(childLimit: number) {
  const root = new AcpTranscriptParser({ conversationId: CONVERSATION });
  const stopDue: string[] = [];
  const router = new SessionRouter(
    {
      onSessionUpdate: (_conversation, _connection, _notification, event) => {
        root.pushEvent(event, at);
        if (event.kind === 'subagent_session') transcripts.settle(event, at);
      },
      onChildSessionUpdate: (_conversation, child, _connection, _notification, event) =>
        transcripts.push(child, event, at),
      onChildStopDue: (_conversation, _connection, claim) => stopDue.push(claim.childSessionId),
      onPermissionRequest: async () => ({ outcome: { outcome: 'selected', optionId: 'allow' } }),
      onCreateTerminal: async () => ({ terminalId: 'terminal' }),
    },
    noopLogger
  );
  let at = 0;
  const transcripts = new SubagentTranscripts(CONVERSATION, () => {}, {
    root,
    childLimit,
    routeFor: (id) => router.childTranscriptRoute(owner, CONVERSATION, id),
    historyLimits: { turns: Infinity, items: Infinity, tools: Infinity },
  });
  router.register(owner, ROOT, CONVERSATION);
  return {
    root,
    router,
    transcripts,
    stopDue,
    stop: () => router.requestStop(owner, CONVERSATION),
    deliver(notification: SessionNotification) {
      at++;
      router.onSessionUpdate(connection, notification, decodeSessionUpdate(notification.update));
    },
    beginReplay() {
      router.unregister(owner, CONVERSATION);
      root.beginReplay(at);
      transcripts.beginReplay();
      return router.beginLoad(owner, ROOT, CONVERSATION);
    },
    endReplay() {
      root.endReplay(at);
      transcripts.endReplay(at);
    },
  };
}

function announcement(
  parent: string,
  child: string,
  state?: 'running' | 'idle' | 'requires_action' | 'unknown'
): SessionNotification {
  return {
    sessionId: parent,
    update: {
      sessionUpdate: 'subagent_update',
      sessionId: child,
      title: child,
      ...(state === undefined ? {} : { state: { state, stopReason: 'end_turn' } }),
    } as SessionUpdate,
  };
}

function task(child: string, parent: string, id: string): SessionNotification {
  return {
    sessionId: child,
    update: {
      sessionUpdate: 'session_message',
      senderSessionId: parent,
      recipientSessionId: child,
      messageId: id,
      content: [{ type: 'text', text: id }],
    } as SessionUpdate,
  };
}

function toolCall(sessionId: string, toolCallId: string): SessionNotification {
  return {
    sessionId,
    update: { sessionUpdate: 'tool_call', toolCallId, title: 'Resume', status: 'pending' },
  };
}

describe('capping subagent transcripts with the ACP router', () => {
  it('protects a held ancestor across an evicted intermediate and cancels a message-first resume', async () => {
    const capped = run(2);
    for (const [parent, child] of [
      [ROOT, 'ancestor'],
      ['ancestor', 'parent'],
      ['parent', 'leaf'],
    ]) {
      capped.deliver(announcement(parent, child, 'running'));
      capped.deliver(task(child, parent, child));
    }
    capped.deliver(announcement('parent', 'leaf', 'idle'));
    expect(capped.transcripts.get('leaf')).toBeUndefined();
    expect(capped.transcripts.row(capped.root, 'leaf')).toMatchObject({ state: 'idle' });
    capped.deliver(announcement(ROOT, 'ancestor', 'idle'));
    capped.deliver(announcement('ancestor', 'parent', 'idle'));
    capped.deliver(announcement(ROOT, 'filler', 'running'));
    capped.deliver(task('filler', ROOT, 'fill'));
    capped.deliver(announcement(ROOT, 'filler', 'idle'));
    expect(capped.transcripts.sessionIds()).toEqual(['ancestor', 'filler']);

    // A metadata-only nested update must not revive the missing parent or count the leaf as running.
    capped.deliver(announcement('parent', 'leaf', 'unknown'));
    expect(capped.transcripts.sessionIds()).toEqual(['ancestor', 'filler']);
    expect(capped.transcripts.runningNestedCount()).toBe(0);

    // The child can speak before its next running announcement, through the same route.
    capped.deliver(task('leaf', 'parent', 'resume'));
    expect(capped.transcripts.sessionIds()).toEqual(['ancestor', 'leaf']);
    expect(capped.transcripts.get('leaf')?.activeTurn?.items[0]).toMatchObject({ text: 'resume' });
    await expect(
      capped.router.onPermissionRequest(connection, {
        sessionId: 'leaf',
        toolCall: { toolCallId: 'permission' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      })
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    await expect(
      capped.router.onCreateTerminal(connection, { sessionId: 'leaf', command: 'ls' })
    ).resolves.toEqual({ terminalId: 'terminal' });
    capped.deliver(toolCall('parent', 'resume'));
    expect(capped.stop().map((claim) => claim.childSessionId)).toEqual([]);
    capped.deliver(announcement('parent', 'leaf', 'running'));
    expect(capped.stopDue).toEqual(['leaf']);
    expect(capped.stop()).toEqual([]);
    capped.deliver(announcement('parent', 'leaf', 'idle'));
    capped.deliver(announcement('ancestor', 'parent', 'idle'));
    expect(capped.transcripts.runningNestedCount()).toBe(0);
    expect(capped.transcripts.sessionIds().length).toBeLessThanOrEqual(2);
  });

  it('matches an uncapped run through interleaved nested activity, resumptions, Stops and replay', () => {
    for (let seed = 1; seed <= 160; seed++) {
      const capped = run(LIMIT);
      const uncapped = run(Infinity);
      const events: SessionNotification[] = [];
      const parents = new Map<string, string>();
      const running = new Set<string>();
      const pending = new Set<string>();
      let entropy = seed;
      const choose = (count: number) => {
        entropy ^= entropy << 13;
        entropy ^= entropy >>> 17;
        entropy ^= entropy << 5;
        return (entropy >>> 0) % count;
      };
      const send = (notification: SessionNotification) => {
        events.push(notification);
        const held = new Set(capped.transcripts.sessionIds());
        capped.deliver(notification);
        uncapped.deliver(notification);
        // An already-held ancestor of any open transcript must stay held through eviction.
        for (const id of uncapped.transcripts.sessionIds()) {
          if (!uncapped.transcripts.get(id)?.activeTurn) continue;
          for (let ancestor = parents.get(id); ancestor; ancestor = parents.get(ancestor)) {
            if (held.has(ancestor)) expect(capped.transcripts.get(ancestor)).toBeDefined();
          }
        }
      };
      const setRunning = (id: string) => {
        send(announcement(parents.get(id)!, id, 'running'));
        running.add(id);
        pending.delete(id);
      };
      const settle = (id: string) => {
        send(announcement(parents.get(id)!, id, 'idle'));
        running.delete(id);
        pending.delete(id);
      };
      const check = (step: number) => {
        const message = `seed ${seed}, step ${step}`;
        expect(capped.stopDue, message).toEqual(uncapped.stopDue);
        expect(capped.root.history, message).toEqual(uncapped.root.history);
        expect(capped.root.activeTurn, message).toEqual(uncapped.root.activeTurn);
        expect(capped.transcripts.runningNestedCount(), message).toBe(
          uncapped.transcripts.runningNestedCount()
        );
        expect(capped.router.activeChildSessionIds(owner, CONVERSATION).sort(), message).toEqual(
          [...running].sort()
        );
        const needed = new Set<string>();
        for (const id of parents.keys()) {
          const reference = uncapped.transcripts.get(id);
          const received = capped.transcripts.get(id);
          if (reference?.activeTurn) {
            expect(received?.activeTurn?.initiator, message).toBe(reference.activeTurn.initiator);
            const messages = (parser: AcpTranscriptParser) =>
              parser.activeTurn?.items.flatMap((item) =>
                item.kind === 'message' ? [item.text] : []
              );
            expect(messages(received!), message).toEqual(messages(reference));
          }
          if (reference?.activeTurn || running.has(id)) {
            for (
              let ancestor: string | undefined = id;
              ancestor;
              ancestor = parents.get(ancestor)
            ) {
              if (capped.transcripts.get(ancestor)) needed.add(ancestor);
            }
          }
        }
        expect(capped.transcripts.sessionIds().length, message).toBeLessThanOrEqual(
          Math.max(LIMIT, needed.size)
        );
      };
      let step = 0;
      try {
        for (; step < 100; step++) {
          const ids = [...parents.keys()];
          const available = ids.filter((id) => !running.has(id) && !pending.has(id));
          const choice = choose(8);
          if (ids.length === 0 || (choice < 2 && ids.length < 22)) {
            const parent = [ROOT, ...ids][choose(ids.length + 1)];
            const id = `child-${ids.length}`;
            parents.set(id, parent);
            setRunning(id);
            send(task(id, parent, `start-${step}`));
          } else if (choice === 2 && available.length > 0) {
            const id = available[choose(available.length)];
            if (choose(2)) setRunning(id);
            else pending.add(id);
            send(task(id, parents.get(id)!, `resume-${step}`));
          } else if (choice === 3 && pending.size > 0) {
            setRunning([...pending][choose(pending.size)]);
          } else if (choice === 4 && running.size > 0) {
            settle([...running][choose(running.size)]);
          } else if (choice === 5) {
            const claimIds = (scenario: ReturnType<typeof run>) =>
              scenario.stop().map((claim) => claim.childSessionId);
            expect(claimIds(capped)).toEqual(claimIds(uncapped));
          } else if (choice === 6 && available.length > 0) {
            const id = available[choose(available.length)];
            send(announcement(parents.get(id)!, id, 'unknown'));
          } else if (running.size > 0) {
            const id = [...running][choose(running.size)];
            send({
              sessionId: id,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `chunk-${step}` },
              },
            });
          }
          check(step);
        }
        for (const id of [...running, ...pending]) settle(id);
        check(step);
        expect(capped.transcripts.runningNestedCount()).toBe(0);
        expect(uncapped.transcripts.sessionIds().length).toBeGreaterThan(LIMIT);

        const heldLive = capped.transcripts.sessionIds().sort();
        const finish = [capped.beginReplay(), uncapped.beginReplay()];
        for (const event of events) {
          capped.deliver(event);
          uncapped.deliver(event);
        }
        for (const endLoad of finish) endLoad();
        capped.endReplay();
        uncapped.endReplay();
        expect(capped.transcripts.sessionIds().sort()).toEqual(heldLive);
        expect(capped.transcripts.runningNestedCount()).toBe(0);
      } catch (error) {
        throw new Error(`Subagent retention seed ${seed}, step ${step}`, { cause: error });
      }
    }
  }, 60_000);
});
