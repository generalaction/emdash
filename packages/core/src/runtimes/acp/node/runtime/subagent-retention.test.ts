import type { SessionNotification, SessionUpdate } from '@agentclientprotocol/sdk';
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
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
  const changed: string[] = [];
  const transcripts = new SubagentTranscripts(CONVERSATION, (id) => changed.push(id), {
    root,
    childLimit,
    routeFor: (id) => router.childTranscriptRoute(owner, CONVERSATION, id),
  });
  router.register(owner, ROOT, CONVERSATION);
  return {
    root,
    router,
    transcripts,
    stopDue,
    changed,
    stop: () => router.requestStop(owner, CONVERSATION),
    route: (id: string) => router.childTranscriptRoute(owner, CONVERSATION, id),
    deliver(notification: SessionNotification) {
      at++;
      const update = notification.update;
      const nestedId = update._meta?.testNestedId;
      const event: NormalizedEvent =
        update.sessionUpdate === 'tool_call' && typeof nestedId === 'string'
          ? {
              kind: 'subagent',
              toolCallId: update.toolCallId,
              title: update.title,
              status: update.status ?? 'completed',
              agentId: nestedId,
              background: true,
              parentToolCallId: null,
            }
          : decodeSessionUpdate(update);
      router.onSessionUpdate(connection, notification, event);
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
  state?: 'running' | 'idle' | 'requires_action' | 'unknown',
  title?: string
): SessionNotification {
  return {
    sessionId: parent,
    update: {
      sessionUpdate: 'subagent_update',
      sessionId: child,
      ...(title === undefined ? {} : { title }),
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

function launch(
  parent: string,
  child: string,
  title = 'Review implementation',
  status: 'in_progress' | 'completed' = 'completed'
): SessionNotification {
  return {
    sessionId: parent,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: `launch-${child}`,
      title,
      status,
      _meta: { testNestedId: child },
    },
  };
}

function finishChild(scenario: ReturnType<typeof run>, id: string) {
  scenario.deliver(announcement(ROOT, id, 'running'));
  scenario.deliver(task(id, ROOT, id));
  scenario.deliver(announcement(ROOT, id, 'idle'));
}

describe('capping subagent transcripts with the ACP router', () => {
  it('keeps the newest 256 live and after reverse settlement with parent history first', () => {
    const ids = Array.from({ length: 300 }, (_, i) => `child-${i}`);
    const live = run(256);
    for (const id of ids) finishChild(live, id);
    expect(live.transcripts.sessionIds()).toEqual(ids.slice(-256));

    const replay = run(256);
    const finish = replay.beginReplay();
    for (const id of ids) replay.deliver(announcement(ROOT, id, 'running'));
    for (const id of ids.slice().reverse()) replay.deliver(announcement(ROOT, id, 'idle'));
    // Child streams can arrive in a different order from their first appearances.
    for (const id of ids.slice().reverse()) replay.deliver(task(id, ROOT, id));
    finish();
    replay.endReplay();
    expect(replay.transcripts.sessionIds().sort()).toEqual(ids.slice(-256).sort());
    expect(replay.transcripts.get('child-299')?.history[0]?.items[0]).toMatchObject({
      text: 'child-299',
    });
    expect(replay.transcripts.droppedConfig('child-0')).toBeDefined();
  });

  it('evicts a settled subtree from the leaf upward', () => {
    const capped = run(2);
    capped.deliver(announcement(ROOT, 'parent', 'running'));
    capped.deliver(task('parent', ROOT, 'parent'));
    capped.deliver(announcement('parent', 'leaf', 'running', 'Read parser'));
    capped.deliver(task('leaf', 'parent', 'leaf'));
    capped.deliver(announcement('parent', 'leaf', 'idle'));
    capped.deliver(announcement(ROOT, 'parent', 'idle'));
    finishChild(capped, 'third');
    expect(capped.transcripts.sessionIds()).toEqual(['parent', 'third']);
    expect(capped.transcripts.row(capped.root, 'leaf')).toMatchObject({ title: 'Read parser' });
    finishChild(capped, 'fourth');
    expect(capped.transcripts.sessionIds()).toEqual(['third', 'fourth']);
    expect(capped.transcripts.row(capped.root, 'leaf')).toMatchObject({ title: 'Read parser' });
  });

  it('pins the oldest active route before its first turn, even if its launch tool completed', () => {
    const capped = run(1);
    capped.deliver(announcement(ROOT, 'parent', 'running'));
    capped.deliver(task('parent', ROOT, 'parent'));
    capped.deliver(launch('parent', 'child'));
    capped.deliver(announcement('parent', 'child', 'running'));
    capped.deliver(launch('parent', 'child'));
    capped.deliver(announcement(ROOT, 'parent', 'idle'));
    capped.deliver({
      sessionId: 'child',
      update: { sessionUpdate: 'session_info_update', title: 'Child' },
    } as SessionNotification);
    expect(capped.transcripts.get('child')?.activeTurn).toBeNull();
    expect(capped.transcripts.get('parent')?.agents[0]?.status).toBe('completed');
    finishChild(capped, 'newer');
    expect(capped.transcripts.sessionIds()).toEqual(['parent', 'child']);
    expect(capped.stop().map((claim) => claim.childSessionId)).toEqual(['child']);
    capped.deliver(announcement('parent', 'child', 'idle'));
    expect(capped.transcripts.sessionIds()).toEqual(['parent']);
  });

  it('lets unknown routes with settled replay history be evicted', () => {
    const capped = run(1);
    const finish = capped.beginReplay();
    for (const id of ['first', 'last']) {
      capped.deliver(announcement(ROOT, id, 'unknown'));
      capped.deliver(task(id, ROOT, id));
    }
    finish();
    capped.endReplay();
    expect(capped.transcripts.sessionIds()).toEqual(['last']);
  });

  it('keeps an evicted child dropped when a late update opens no turn', () => {
    const lateUpdates: Array<{ name: string; update: SessionUpdate }> = [
      { name: 'title', update: { sessionUpdate: 'session_info_update', title: 'Late title' } },
      { name: 'usage', update: { sessionUpdate: 'usage_update', used: 10, size: 100 } },
      {
        name: 'tool update',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'late', status: 'completed' },
      },
      {
        name: 'config',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'opus',
              options: [{ value: 'opus', name: 'Opus' }],
            },
          ],
        },
      },
    ];
    for (const { name, update } of lateUpdates) {
      const capped = run(2);
      // A long-running older child outlives a younger one that is evicted.
      capped.deliver(announcement(ROOT, 'c0', 'running'));
      capped.deliver(task('c0', ROOT, 'c0'));
      finishChild(capped, 'c1');
      finishChild(capped, 'c2');
      capped.deliver(announcement(ROOT, 'c0', 'idle'));
      expect(capped.transcripts.sessionIds(), name).toEqual(['c0', 'c2']);
      const c0History = capped.transcripts.get('c0')?.history;
      expect(c0History, name).toHaveLength(1);

      capped.changed.length = 0;
      capped.deliver({ sessionId: 'c1', update } as SessionNotification);
      expect(capped.transcripts.sessionIds(), name).toEqual(['c0', 'c2']);
      expect(capped.transcripts.get('c0')?.history, name).toBe(c0History);
      expect(capped.transcripts.get('c1'), name).toBeUndefined();
      expect(capped.transcripts.droppedConfig('c1'), name).toBeDefined();
      expect(capped.transcripts.observedSessionIds(), name).toContain('c1');
      expect(capped.changed.length, name).toBeLessThanOrEqual(1);
      if (name === 'config') {
        expect(capped.transcripts.droppedConfig('c1')?.options?.[0], name).toMatchObject({
          currentValue: 'opus',
        });
      }

      // A real resume still gets a fresh transcript and keeps the newest model.
      capped.deliver(task('c1', ROOT, 'resume'));
      expect(capped.transcripts.get('c1')?.activeTurn?.items[0], name).toMatchObject({
        text: 'resume',
      });
      if (name === 'config') {
        expect(capped.transcripts.get('c1')?.config.options?.[0], name).toMatchObject({
          currentValue: 'opus',
        });
      }
      expect(capped.transcripts.sessionIds(), name).toEqual(['c2', 'c1']);
    }
  });

  it('does not briefly revive the oldest evicted child for a late title', () => {
    const capped = run(2);
    for (const id of ['c0', 'c1', 'c2']) finishChild(capped, id);
    capped.changed.length = 0;
    capped.deliver({
      sessionId: 'c0',
      update: { sessionUpdate: 'session_info_update', title: 'Late title' },
    });
    expect(capped.transcripts.sessionIds()).toEqual(['c1', 'c2']);
    expect(capped.transcripts.droppedConfig('c0')).toBeDefined();
    expect(capped.changed).toEqual([]);

    // A resumed child stays dropped until its first turn, which gets a fresh transcript.
    capped.deliver(announcement(ROOT, 'c0', 'running'));
    capped.deliver({
      sessionId: 'c0',
      update: { sessionUpdate: 'session_info_update', title: 'Resumed' },
    });
    expect(capped.transcripts.get('c0')).toBeUndefined();
    expect(capped.transcripts.sessionIds()).toEqual(['c1', 'c2']);
    capped.deliver(task('c0', ROOT, 'resume'));
    expect(capped.transcripts.get('c0')?.activeTurn?.items[0]).toMatchObject({ text: 'resume' });
    expect(capped.transcripts.droppedConfig('c0')).toBeUndefined();
    expect(capped.transcripts.sessionIds()).toEqual(['c2', 'c0']);
  });

  it('keeps a child evicted at the end of a replay dropped when a late update arrives', () => {
    for (const agentLaunched of [false, true]) {
      const name = agentLaunched ? 'Agent-launched' : 'announced';
      const capped = run(2);
      const finish = capped.beginReplay();
      // The oldest child is still running; the younger ones were replayed without a state,
      // so the router keeps their routes active.
      capped.deliver(announcement(ROOT, 'c0', 'running'));
      capped.deliver(task('c0', ROOT, 'c0'));
      for (const id of ['c1', 'c2']) {
        if (agentLaunched) capped.deliver(launch(ROOT, id));
        capped.deliver(announcement(ROOT, id));
        capped.deliver(task(id, ROOT, id));
      }
      finish();
      capped.endReplay();
      expect(capped.transcripts.sessionIds(), name).toEqual(['c0', 'c2']);
      expect(capped.route('c1')?.active, name).toBe(true);
      capped.deliver(announcement(ROOT, 'c0', 'idle'));
      const c0History = capped.transcripts.get('c0')?.history;

      for (const update of [
        { sessionUpdate: 'session_info_update', title: 'Late title' },
        { sessionUpdate: 'usage_update', used: 10, size: 100 },
        { sessionUpdate: 'tool_call_update', toolCallId: 'late', status: 'completed' },
      ] as SessionUpdate[]) {
        capped.changed.length = 0;
        capped.deliver({ sessionId: 'c1', update });
        expect(capped.transcripts.sessionIds(), name).toEqual(['c0', 'c2']);
        expect(capped.transcripts.get('c0')?.history, name).toBe(c0History);
        expect(capped.transcripts.get('c1'), name).toBeUndefined();
        expect(capped.transcripts.droppedConfig('c1'), name).toBeDefined();
        expect(capped.changed, name).toEqual([]);
      }
    }
  });

  it('does not briefly revive the oldest child evicted at the end of a replay', () => {
    const capped = run(2);
    const finish = capped.beginReplay();
    for (const id of ['c0', 'c1', 'c2']) {
      capped.deliver(announcement(ROOT, id));
      capped.deliver(task(id, ROOT, id));
    }
    finish();
    capped.endReplay();
    expect(capped.transcripts.sessionIds()).toEqual(['c1', 'c2']);
    capped.changed.length = 0;
    capped.deliver({
      sessionId: 'c0',
      update: { sessionUpdate: 'session_info_update', title: 'Late title' },
    });
    expect(capped.transcripts.sessionIds()).toEqual(['c1', 'c2']);
    expect(capped.transcripts.droppedConfig('c0')).toBeDefined();
    expect(capped.changed).toEqual([]);
  });

  it('does not count a replayed nested child as running when its evicted parent renames it', () => {
    const capped = run(1);
    const uncapped = run(Infinity);
    for (const scenario of [capped, uncapped]) {
      const finish = scenario.beginReplay();
      scenario.deliver(announcement(ROOT, 'p', 'running'));
      scenario.deliver(task('p', ROOT, 'p'));
      // Replayed without a state: replay settles it, the router keeps its route active.
      scenario.deliver(announcement('p', 'k'));
      scenario.deliver(task('k', 'p', 'k'));
      scenario.deliver(announcement(ROOT, 'p', 'idle'));
      finishChild(scenario, 'x');
      finish();
      scenario.endReplay();
    }
    expect(capped.transcripts.sessionIds()).toEqual(['x']);
    expect(capped.route('k')).toMatchObject({ active: true, runEnded: false });

    for (const scenario of [capped, uncapped]) {
      scenario.deliver(announcement('p', 'k', undefined, 'Renamed'));
    }
    expect(capped.transcripts.get('p')).toBeUndefined();
    expect(capped.transcripts.row(capped.root, 'k')).toMatchObject({
      title: 'Renamed',
      state: 'idle',
    });
    expect(uncapped.transcripts.runningNestedCount()).toBe(0);
    expect(capped.transcripts.runningNestedCount()).toBe(0);
  });

  it('lets a replayed Agent-launched grandchild release its ancestors once its parent is dropped', () => {
    const capped = run(1);
    const finish = capped.beginReplay();
    capped.deliver(announcement(ROOT, 'gp', 'running'));
    capped.deliver(task('gp', ROOT, 'gp'));
    capped.deliver(announcement('gp', 'p', 'running'));
    capped.deliver(task('p', 'gp', 'p'));
    capped.deliver(launch('p', 'kid'));
    capped.deliver(announcement('p', 'kid'));
    capped.deliver(task('kid', 'p', 'kid'));
    capped.deliver(announcement('gp', 'p', 'idle'));
    capped.deliver(announcement(ROOT, 'gp', 'idle'));
    for (const id of ['x1', 'last']) finishChild(capped, id);
    finish();
    capped.endReplay();
    expect(capped.route('kid')?.active).toBe(true);
    expect(capped.transcripts.sessionIds()).toEqual(['last']);
  });

  it('does not scan for eviction on chunks of an existing child over the limit', () => {
    const routeFor = vi.fn(() => ({ parentSessionId: ROOT, active: true, runEnded: false }));
    const transcripts = new SubagentTranscripts(CONVERSATION, () => {}, {
      childLimit: 2,
      routeFor,
    });
    const text = (text: string): NormalizedEvent => ({
      kind: 'message',
      role: 'assistant',
      messageId: 'reply',
      text,
    });
    for (const id of ['c0', 'c1', 'c2']) transcripts.push(id, text(id), 1);
    expect(transcripts.sessionIds()).toEqual(['c0', 'c1', 'c2']);
    routeFor.mockClear();
    for (let i = 0; i < 20; i++) transcripts.push('c1', text(`chunk ${i}`), 2 + i);
    expect(routeFor).not.toHaveBeenCalled();
  });

  it('lets unstated Agent-launched children replayed as completed be evicted', () => {
    const capped = run(2);
    const ids = ['ag0', 'ag1', 'ag2', 'ag3', 'ag4'];
    const finish = capped.beginReplay();
    for (const id of ids) {
      // The oldest launch call never completed in the replayed history.
      const status = id === 'ag0' ? 'in_progress' : 'completed';
      capped.deliver(launch(ROOT, id, 'Review implementation', status));
      capped.deliver(announcement(ROOT, id));
      capped.deliver(task(id, ROOT, id));
    }
    finish();
    capped.endReplay();
    expect(capped.root.agents.map((agent) => agent.status)).toEqual([
      'running',
      ...ids.slice(1).map(() => 'completed'),
    ]);
    expect(capped.transcripts.sessionIds()).toEqual(['ag0', 'ag4']);

    // A live run of a replayed child is protected again before its first turn (probe E).
    capped.deliver(announcement(ROOT, 'ag4', 'running'));
    capped.deliver(launch(ROOT, 'ag4'));
    expect(capped.root.agents.at(-1)).toMatchObject({ agentId: 'ag4', status: 'completed' });
    finishChild(capped, 'new0');
    finishChild(capped, 'new1');
    expect(capped.transcripts.sessionIds()).toEqual(['ag0', 'ag4']);
    // Routes outlive transcripts: Stop still reaches every replayed child the router holds active.
    expect(capped.stop().map((claim) => claim.childSessionId)).toEqual(ids);
  });

  it('keeps the model and Agent-launched title when a nested child resumes under an evicted parent', () => {
    const capped = run(1);
    const uncapped = run(Infinity);
    for (const scenario of [capped, uncapped]) {
      scenario.deliver(announcement(ROOT, 'parent', 'running'));
      scenario.deliver(task('parent', ROOT, 'parent'));
      scenario.deliver(launch('parent', 'leaf'));
      scenario.deliver(announcement('parent', 'leaf', 'running'));
      scenario.deliver(task('leaf', 'parent', 'leaf'));
      scenario.deliver({
        sessionId: 'leaf',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'haiku',
              options: [{ value: 'haiku', name: 'Haiku' }],
            },
          ],
        },
      });
      scenario.deliver(announcement('parent', 'leaf', 'idle'));
      scenario.deliver(announcement(ROOT, 'parent', 'idle'));
      finishChild(scenario, 'filler');
    }
    expect(capped.transcripts.get('parent')).toBeUndefined();
    expect(capped.transcripts.droppedConfig('leaf')?.options?.[0]).toMatchObject({
      currentValue: 'haiku',
    });
    for (const scenario of [capped, uncapped]) {
      scenario.deliver(task('leaf', 'parent', 'resume'));
      scenario.deliver(announcement('parent', 'leaf', 'running'));
    }
    expect(capped.transcripts.get('leaf')?.config.options?.[0]).toMatchObject({
      currentValue: 'haiku',
    });
    expect(capped.transcripts.get('parent')?.subagentRow('leaf')).toMatchObject({
      title: 'Review implementation',
    });
    expect(capped.transcripts.runningNestedCount()).toBe(uncapped.transcripts.runningNestedCount());
    expect(capped.stop()).toEqual(uncapped.stop());
    capped.deliver(announcement('parent', 'leaf', 'running', 'Updated title'));
    capped.deliver(announcement('parent', 'leaf', 'requires_action'));
    expect(capped.transcripts.get('parent')?.subagentRow('leaf')).toMatchObject({
      title: 'Updated title',
      state: 'requires_action',
    });
  });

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
        expect(
          [...parents.keys()]
            .filter((id) => capped.router.childTranscriptRoute(owner, CONVERSATION, id)?.active)
            .sort(),
          message
        ).toEqual([...running].sort());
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
            if (running.has(parent) && choose(4) === 0) send(launch(parent, id));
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

        const finish = [capped.beginReplay(), uncapped.beginReplay()];
        for (const event of events) {
          capped.deliver(event);
          uncapped.deliver(event);
        }
        for (const endLoad of finish) endLoad();
        capped.endReplay();
        uncapped.endReplay();
        expect(capped.transcripts.sessionIds()).toHaveLength(LIMIT);
        expect(capped.transcripts.runningNestedCount()).toBe(0);
      } catch (error) {
        throw new Error(`Subagent retention seed ${seed}, step ${step}`, { cause: error });
      }
    }
  }, 60_000);
});
