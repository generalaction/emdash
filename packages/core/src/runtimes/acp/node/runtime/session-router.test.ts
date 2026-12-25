import type { SessionNotification } from '@agentclientprotocol/sdk';
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import type { AcpConnectionContext } from '#runtimes/acp/node/connection/source';
import { SessionRouter, type SessionRouteTarget } from './session-router';

describe('SessionRouter', () => {
  it('forgets a pending session/new when its process generation is invalidated', () => {
    // The process can exit (or be invalidated) before its in-flight session/new rejects: the
    // dead generation must not keep holding updates, and the next generation works normally.
    const target = targetSpy();
    const warn = vi.fn();
    const router = new SessionRouter(target, { ...noopLogger, warn });
    const dead = 'claude:/repo:1';
    const pendingOnDead = router.beginNew(dead);
    router.invalidate(dead);
    const pendingNew = (router as unknown as { pendingNew: Map<string, unknown> }).pendingNew;
    expect(pendingNew.has(dead)).toBe(false);

    // A new chat on the replacement generation gets its own early update.
    const live = 'claude:/repo:2';
    const pending = router.beginNew(live);
    router.onSessionUpdate(context(2), notification('new-2', 'early'), event('early'));
    expect(pending.claim('new-2', 'conversation-n')).toBe(true);
    expect(
      target.onSessionUpdate.mock.calls.map(([id, , params]) => [id, params.sessionId])
    ).toEqual([['conversation-n', 'new-2']]);

    // Late traffic of the dead generation is dropped (logged), not held.
    warn.mockClear();
    router.onSessionUpdate(context(1), notification('late-1', 'late'), event('late'));
    expect(warn).toHaveBeenCalledWith(
      'SessionManager: sessionUpdate for unknown sessionId',
      expect.objectContaining({ processOwner: dead, sessionId: 'late-1' })
    );
    pendingOnDead.end();
    expect(pendingNew.size).toBe(0);
    expect(target.onSessionUpdate).toHaveBeenCalledTimes(1);
  });

  it('drops unknown updates instead of retaining them for a later registration', () => {
    const target = targetSpy();
    const router = new SessionRouter(target, noopLogger);
    const connection = context(1);
    const owner = 'claude:/repo:1';

    router.onSessionUpdate(connection, notification('late', 'first'), event('first'));
    router.register(owner, 'late', 'conversation-a');

    expect(target.onSessionUpdate).not.toHaveBeenCalled();
  });

  it('routes only the requested session id during a load and never adopts another', () => {
    const target = targetSpy();
    const router = new SessionRouter(target, noopLogger);
    const connection = context(1);
    const endLoad = router.beginLoad('claude:/repo:1', 'requested', 'conversation-a');

    router.onSessionUpdate(connection, notification('requested', 'first'), event('first'));
    // An unknown id may be another conversation's new session (#3602): dropped, not adopted.
    router.onSessionUpdate(connection, notification('other', 'first'), event('first'));
    router.register('claude:/repo:1', 'other', 'conversation-b');
    router.onSessionUpdate(connection, notification('other', 'second'), event('second'));

    expect(
      target.onSessionUpdate.mock.calls.map(([id, , params]) => [id, params.sessionId])
    ).toEqual([
      ['conversation-a', 'requested'],
      ['conversation-b', 'other'],
    ]);
    endLoad();
  });

  it('rejects overlapping provisional loads for one process owner', () => {
    const router = new SessionRouter(targetSpy(), noopLogger);
    const owner = 'claude:/repo:1';
    const endLoad = router.beginLoad(owner, 'session-a', 'conversation-a');

    expect(() => router.beginLoad(owner, 'session-b', 'conversation-b')).toThrow(
      'ACP load already active'
    );

    endLoad();
    const endSecondLoad = router.beginLoad(owner, 'session-b', 'conversation-b');
    endSecondLoad();
  });

  it('drops routes and provisional loading state when a generation is invalidated', () => {
    const target = targetSpy();
    const router = new SessionRouter(target, noopLogger);
    const connection = context(1);
    const owner = 'claude:/repo:1';
    router.beginLoad(owner, 'loaded', 'conversation-a');

    router.invalidate(owner);
    router.onSessionUpdate(connection, notification('loaded', 'first'), event('first'));
    router.onSessionUpdate(connection, notification('rebound', 'second'), event('second'));

    expect(target.onSessionUpdate).not.toHaveBeenCalled();
    expect(router.hasRoutesFor('conversation-a')).toBe(false);
    expect(router.isLoadingConversation('conversation-a')).toBe(false);
  });

  describe('child sessions announced by subagent_update', () => {
    const owner = 'claude:/repo:1';

    /** Parent session 'parent' of conversation-a launches child 'child' from call 'agent'. */
    function launched(options: { link?: boolean } = {}) {
      const warn = vi.fn();
      const target = targetSpy();
      const router = new SessionRouter(target, { ...noopLogger, warn });
      const connection = context(1);
      router.register(owner, 'parent', 'conversation-a');
      router.onSessionUpdate(connection, notification('parent', 'tool_call'), agentCall('agent'));
      router.onSessionUpdate(connection, announcement('parent', 'child'), event('announce'));
      if (options.link !== false) {
        router.onSessionUpdate(connection, message('child', 'agent', 'parent'), event('msg'));
      }
      target.onSessionUpdate.mockClear();
      target.onChildSessionUpdate.mockClear();
      return { target, router, connection, warn };
    }

    /** What the router delivered to child transcripts. */
    function forwarded(target: ReturnType<typeof targetSpy>) {
      return target.onChildSessionUpdate.mock.calls.map(
        ([conversationId, childSessionId, , params, ev]) => ({
          conversationId,
          childSessionId,
          sessionId: params.sessionId,
          toolCallId: 'toolCallId' in ev ? ev.toolCallId : undefined,
          parentToolCallId: 'parentToolCallId' in ev ? ev.parentToolCallId : undefined,
        })
      );
    }

    describe('child transcripts', () => {
      it('delivers every child update to the child transcript, unchanged, never to the parent', () => {
        const { target, router, connection } = launched();
        const thinking: NormalizedEvent = { kind: 'thinking', messageId: null, text: 'hm' };
        const reply: NormalizedEvent = {
          kind: 'message',
          role: 'assistant',
          messageId: 'm1',
          text: 'done',
        };

        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', 'agent'));
        router.onSessionUpdate(connection, notification('child', 'agent_thought_chunk'), thinking);
        router.onSessionUpdate(connection, notification('child', 'agent_message_chunk'), reply);

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
        expect(target.onChildSessionUpdate.mock.calls.map(([, , , , ev]) => ev)).toEqual([
          tool('c1', 'agent'),
          thinking,
          reply,
        ]);
        expect(forwarded(target)).toEqual([
          {
            conversationId: 'conversation-a',
            childSessionId: 'child',
            sessionId: 'child',
            toolCallId: 'c1',
            parentToolCallId: 'agent',
          },
          {
            conversationId: 'conversation-a',
            childSessionId: 'child',
            sessionId: 'child',
            toolCallId: undefined,
            parentToolCallId: undefined,
          },
          {
            conversationId: 'conversation-a',
            childSessionId: 'child',
            sessionId: 'child',
            toolCallId: undefined,
            parentToolCallId: undefined,
          },
        ]);
      });

      it('delivers child updates before any link to the parent call', () => {
        const { target, router, connection } = launched({ link: false });

        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));

        expect(forwarded(target).map((row) => row.toolCallId)).toEqual(['c1']);
      });

      it('delivers the parent message to the child transcript', () => {
        const { target, router, connection } = launched({ link: false });

        router.onSessionUpdate(connection, message('child', 'agent', 'parent'), event('msg'));

        expect(target.onChildSessionUpdate).toHaveBeenCalledOnce();
        expect(target.onSessionUpdate).not.toHaveBeenCalled();
      });

      it('routes a nested child announced on a child session to its own transcript', () => {
        const { target, router, connection } = launched();

        router.onSessionUpdate(connection, announcement('child', 'grandchild'), event('nested'));
        router.onSessionUpdate(
          connection,
          notification('grandchild', 'tool_call'),
          tool('g1', null)
        );

        expect(forwarded(target).map((row) => [row.childSessionId, row.toolCallId])).toEqual([
          ['child', undefined],
          ['grandchild', 'g1'],
        ]);
        expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual([
          'child',
          'grandchild',
        ]);
      });

      it.each([
        ['cancels', 'before', 1],
        ['spares', 'after', 0],
      ] as const)(
        '%s a nested child announced after Stop whose launch call came %s it',
        (_label, when, cancels) => {
          const { target, router, connection } = launched();
          const spawn = () =>
            router.onSessionUpdate(
              connection,
              notification('child', 'tool_call'),
              tool('spawn', null)
            );
          if (when === 'before') spawn();
          expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);
          if (when === 'after') spawn();

          router.onSessionUpdate(connection, announcement('child', 'grandchild'), event('nested'));
          router.onSessionUpdate(
            connection,
            message('grandchild', 'spawn', 'child'),
            event('link')
          );

          expect(target.onChildStopDue).toHaveBeenCalledTimes(cancels);
          if (cancels) {
            expect(target.onChildStopDue).toHaveBeenCalledWith(
              'conversation-a',
              connection,
              expect.objectContaining({ childSessionId: 'grandchild' })
            );
          }
        }
      );

      it('treats an unknown state as no activity, so a later Stop never claims the child', async () => {
        const { target, router, connection } = launched();
        target.onPermissionRequest.mockResolvedValue({
          outcome: { outcome: 'selected', optionId: 'allow' },
        });
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'idle', stopReason: 'end_turn' }),
          event('idle')
        );
        // codex-acp reports `unknown` for children that already went idle.
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'unknown' }),
          event('unknown')
        );

        expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual([]);
        expect(router.requestStop(owner, 'conversation-a')).toEqual([]);
        expect(await router.onPermissionRequest(connection, permission('child'))).toEqual({
          outcome: { outcome: 'selected', optionId: 'allow' },
        });
      });

      it("keeps the parent's own updates on the parent transcript", () => {
        const { target, router, connection } = launched();

        router.onSessionUpdate(connection, notification('parent', 'tool_call'), tool('p1', null));

        expect(target.onSessionUpdate).toHaveBeenCalledOnce();
        expect(target.onChildSessionUpdate).not.toHaveBeenCalled();
      });
    });

    describe('one lookup for every session id', () => {
      it('rejects an announcement that names a session already registered on any connection', () => {
        const target = targetSpy();
        const warn = vi.fn();
        const router = new SessionRouter(target, { ...noopLogger, warn });
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');
        router.register('codex:/repo:1', 'other-session', 'conversation-b');

        router.onSessionUpdate(connection, announcement('parent', 'other-session'), event('a'));

        expect(warn).toHaveBeenCalledWith(
          'SessionManager: rejected child session announcement for a known sessionId',
          expect.objectContaining({ childSessionId: 'other-session' })
        );
      });

      it('never rebinds a child to a different parent', () => {
        const { target, router, connection } = launched();
        router.register(owner, 'second-parent', 'conversation-b');

        router.onSessionUpdate(connection, announcement('second-parent', 'child'), event('again'));
        target.onSessionUpdate.mockClear();
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));

        expect(forwarded(target)).toEqual([
          {
            conversationId: 'conversation-a',
            childSessionId: 'child',
            sessionId: 'child',
            toolCallId: 'c1',
            parentToolCallId: null,
          },
        ]);
      });

      it('binds a child to the announcing connection only', () => {
        const { target, router } = launched();

        router.onSessionUpdate(context(2), notification('child', 'tool_call'), tool('c1', null));

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
        expect(target.onChildSessionUpdate).not.toHaveBeenCalled();
      });

      it('refuses a root registration over a live child id', () => {
        const { target, router, connection, warn } = launched();

        expect(router.register(owner, 'child', 'conversation-b')).toBe(false);
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));

        expect(warn).toHaveBeenCalledWith(
          'SessionManager: refused root session registration for a child session id',
          expect.objectContaining({ sessionId: 'child', childConversationId: 'conversation-a' })
        );
        expect(forwarded(target)[0]?.conversationId).toBe('conversation-a');
      });

      it('refuses a load that names a live child and keeps the child with its owner', async () => {
        const { target, router, connection } = launched();
        target.onCreateTerminal.mockResolvedValue({ terminalId: 't1' });
        target.onPermissionRequest.mockResolvedValue({
          outcome: { outcome: 'selected', optionId: 'allow' },
        });
        expect(() => router.beginLoad(owner, 'child', 'conversation-b')).toThrow(
          'belongs to a subagent'
        );

        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));
        await router.onPermissionRequest(connection, permission('child'));
        await router.onCreateTerminal(connection, { sessionId: 'child', command: 'ls' });
        router.unregister(owner, 'conversation-b');
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c2', null));

        expect(target.onChildSessionUpdate.mock.calls.map(([id]) => id)).toEqual([
          'conversation-a',
          'conversation-a',
        ]);
        expect(target.onPermissionRequest.mock.calls[0]?.[0]).toBe('conversation-a');
        expect(target.onCreateTerminal.mock.calls[0]?.[0]).toBe('conversation-a');
      });

      it('does not let a load adopt an unknown permission or terminal session id', async () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.beginLoad(owner, 'loading', 'conversation-b');

        await expect(
          router.onPermissionRequest(connection, permission('stranger'))
        ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
        expect(() =>
          router.onCreateTerminal(connection, { sessionId: 'stranger', command: 'ls' })
        ).toThrow('no conversation');
        expect(target.onPermissionRequest).not.toHaveBeenCalled();
        expect(target.onCreateTerminal).not.toHaveBeenCalled();
      });

      it('routes a child terminal request to the owning conversation', async () => {
        const { target, router, connection } = launched();
        target.onCreateTerminal.mockResolvedValue({ terminalId: 't1' });

        await router.onCreateTerminal(connection, { sessionId: 'child', command: 'ls' });

        expect(target.onCreateTerminal.mock.calls[0]?.[0]).toBe('conversation-a');
      });

      it('removes child routes and call numbers when the conversation is unregistered', () => {
        const { target, router, connection } = launched();

        router.unregister(owner, 'conversation-a');
        router.register(owner, 'parent', 'conversation-a');
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
        expect(target.onChildSessionUpdate).not.toHaveBeenCalled();
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual([]);
      });

      it('removes child routes when the process generation is invalidated', () => {
        const { target, router, connection } = launched();

        router.invalidate(owner);
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
        expect(target.onChildSessionUpdate).not.toHaveBeenCalled();
      });
    });

    describe('permission requests', () => {
      it('routes a child request to the parent conversation', async () => {
        const { target, router, connection } = launched();
        target.onPermissionRequest.mockResolvedValue({
          outcome: { outcome: 'selected', optionId: 'allow' },
        });

        const response = await router.onPermissionRequest(connection, permission('child'));

        expect(target.onPermissionRequest.mock.calls[0]?.[0]).toBe('conversation-a');
        expect(response).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
      });

      it('routes a request from a child that reported idle (a resume can ask first)', async () => {
        const { target, router, connection } = launched();
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'idle', stopReason: 'end_turn' }),
          event('idle')
        );

        await router.onPermissionRequest(connection, permission('child'));

        expect(target.onPermissionRequest).toHaveBeenCalledOnce();
      });

      it('cancels a request from a child a Stop is cancelling', async () => {
        const { target, router, connection } = launched();
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);

        await expect(router.onPermissionRequest(connection, permission('child'))).resolves.toEqual({
          outcome: { outcome: 'cancelled' },
        });
        expect(target.onPermissionRequest).not.toHaveBeenCalled();
      });

      it('routes again once a stopped child starts a new run', async () => {
        const { target, router, connection } = launched();
        ids(router.requestStop(owner, 'conversation-a'));
        router.onSessionUpdate(connection, notification('parent', 'tool_call'), tool('send', null));
        router.onSessionUpdate(connection, message('child', 'send', 'parent'), event('resume'));

        await router.onPermissionRequest(connection, permission('child'));

        expect(target.onPermissionRequest).toHaveBeenCalledOnce();
      });

      it('cancels a forged child id from another connection', async () => {
        const { target, router } = launched();

        await expect(router.onPermissionRequest(context(2), permission('child'))).resolves.toEqual({
          outcome: { outcome: 'cancelled' },
        });
        expect(target.onPermissionRequest).not.toHaveBeenCalled();
      });
    });

    describe('durable child ids (third review)', () => {
      /** conversation-a on `owner` launched durable child 'agent-x' from call 'agent'. */
      function launchedDurable() {
        const target = targetSpy();
        target.onPermissionRequest.mockResolvedValue({
          outcome: { outcome: 'selected', optionId: 'allow' },
        });
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');
        router.register(owner, 'parent-b', 'conversation-b');
        router.onSessionUpdate(connection, notification('parent', 'tool_call'), agentCall('agent'));
        router.onSessionUpdate(connection, announcement('parent', 'agent-x'), event('a'));
        router.onSessionUpdate(connection, message('agent-x', 'agent', 'parent'), event('m'));
        return { target, router, connection };
      }

      function replay(
        router: SessionRouter,
        connection: AcpConnectionContext,
        processOwner: string,
        root: string
      ) {
        const endLoad = router.beginLoad(processOwner, root, 'conversation-a');
        router.onSessionUpdate(connection, notification(root, 'tool_call'), agentCall('agent'));
        router.onSessionUpdate(connection, announcement(root, 'agent-x'), event('again'));
        router.onSessionUpdate(connection, message('agent-x', 'agent', root), event('m'));
        router.onSessionUpdate(
          connection,
          notification('agent-x', 'tool_call'),
          tool('c1', 'agent')
        );
        endLoad();
      }

      it('R3-1: reopening on the same live process owner takes its own child back', async () => {
        const { target, router, connection } = launchedDurable();
        router.unregister(owner, 'conversation-a');
        target.onChildSessionUpdate.mockClear();

        replay(router, connection, owner, 'parent');

        expect(forwarded(target).filter((row) => row.toolCallId === 'c1')).toEqual([
          {
            conversationId: 'conversation-a',
            childSessionId: 'agent-x',
            sessionId: 'agent-x',
            toolCallId: 'c1',
            parentToolCallId: 'agent',
          },
        ]);
        await router.onPermissionRequest(connection, permission('agent-x'));
        expect(target.onPermissionRequest.mock.calls.at(-1)?.[0]).toBe('conversation-a');
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['agent-x']);
      });

      it('R3-2: reopening on a different process owner while the first is alive takes it back', () => {
        const { target, router } = launchedDurable();
        router.unregister(owner, 'conversation-a');
        const other = 'claude:/repo:2';
        router.register(other, 'parent-2', 'conversation-a');
        target.onChildSessionUpdate.mockClear();

        replay(router, context(2), other, 'parent-2');

        expect(router.activeChildSessionIds(other, 'conversation-a')).toEqual(['agent-x']);
        expect(forwarded(target).some((row) => row.toolCallId === 'c1')).toBe(true);
      });

      it('keeps another conversation from binding or adopting a retired child id', () => {
        const { target, router, connection } = launchedDurable();
        router.unregister(owner, 'conversation-a');
        router.onSessionUpdate(connection, announcement('parent-b', 'agent-x'), event('steal'));
        const endLoad = router.beginLoad(owner, 'loading', 'conversation-c');
        target.onSessionUpdate.mockClear();

        router.onSessionUpdate(
          connection,
          notification('agent-x', 'tool_call'),
          tool('late', null)
        );
        endLoad();

        expect(router.activeChildSessionIds(owner, 'conversation-b')).toEqual([]);
        expect(router.register(owner, 'agent-x', 'conversation-c')).toBe(false);
        expect(target.onSessionUpdate).not.toHaveBeenCalled();
      });

      it('does not let a retired child crowd out a new session’s early updates', () => {
        // A closed conversation's subagent may keep streaming. While a new session is pending,
        // its traffic must not fill the bounded hold and push the new session's updates out.
        const { target, router, connection } = launchedDurable();
        router.unregister(owner, 'conversation-a');
        const pending = router.beginNew(owner);
        for (let i = 0; i < 300; i++) {
          router.onSessionUpdate(
            connection,
            notification('agent-x', 'tool_call'),
            tool(`t${i}`, null)
          );
        }
        router.onSessionUpdate(connection, notification('new-1', 'commands'), event('early'));
        target.onSessionUpdate.mockClear();

        expect(pending.claim('new-1', 'conversation-n')).toBe(true);
        expect(
          target.onSessionUpdate.mock.calls.map(([id, , params]) => [id, params.sessionId])
        ).toEqual([['conversation-n', 'new-1']]);
      });

      it('forgets the oldest retired id beyond the bound', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');
        for (let i = 0; i <= 1024; i++) {
          router.onSessionUpdate(connection, announcement('parent', `retired-${i}`), event('a'));
        }
        router.unregister(owner, 'conversation-a');

        expect(router.register(owner, 'retired-0', 'conversation-b')).toBe(true);
        expect(router.register(owner, 'retired-1', 'conversation-b')).toBe(false);
      });
    });

    describe('runs and claims (third review)', () => {
      function idleThenResume(router: SessionRouter, connection: AcpConnectionContext) {
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'idle', stopReason: 'end_turn' }),
          event('idle')
        );
        router.onSessionUpdate(connection, notification('parent', 'tool_call'), tool('send', null));
      }

      it('R3-3: Stop between a resumed child running and its link sends one cancel', () => {
        const { target, router, connection } = launched();
        idleThenResume(router, connection);
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('running'));

        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);
        router.onSessionUpdate(connection, message('child', 'send', 'parent'), event('link'));

        expect(target.onChildStopDue).not.toHaveBeenCalled();
      });

      it('cancels a resumed run once when its link comes before its running update', () => {
        const { target, router, connection } = launched();
        idleThenResume(router, connection);
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual([]);
        router.onSessionUpdate(connection, message('child', 'send', 'parent'), event('link'));
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('running'));
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'requires_action' }),
          event('r')
        );
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('running-again'));

        expect(target.onChildStopDue).toHaveBeenCalledOnce();
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual([]);
      });

      it('treats a steer newer than the claim as a new run, and one older as the claimed run', () => {
        const { target, router, connection } = launched();
        router.onSessionUpdate(
          connection,
          notification('parent', 'tool_call'),
          tool('steer-old', null)
        );
        router.requestStop(owner, 'conversation-a');
        router.onSessionUpdate(connection, message('child', 'steer-old', 'parent'), event('old'));
        expect(target.onChildStopDue).not.toHaveBeenCalled();

        router.onSessionUpdate(
          connection,
          notification('parent', 'tool_call'),
          tool('steer-new', null)
        );
        router.onSessionUpdate(connection, message('child', 'steer-new', 'parent'), event('new'));
        expect(target.onChildStopDue).not.toHaveBeenCalled();
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);
      });

      it('releases only its own claim', () => {
        const { router, connection } = launched();
        const [first] = router.requestStop(owner, 'conversation-a');
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'idle' }),
          event('i')
        );
        router.onSessionUpdate(connection, notification('parent', 'tool_call'), tool('send', null));
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('running'));
        router.onSessionUpdate(connection, message('child', 'send', 'parent'), event('link'));
        const [second] = router.requestStop(owner, 'conversation-a');
        expect(second).toBeDefined();

        router.releaseChildCancel(owner, 'conversation-a', first!);

        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual([]);
        router.releaseChildCancel(owner, 'conversation-a', second!);
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);
      });
    });

    describe('replayed child events', () => {
      it('delivers replayed child events in order without waiting for a link', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        const endLoad = router.beginLoad(owner, 'parent', 'conversation-a');
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('a'));
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c2', 'c1'));
        endLoad();

        expect(forwarded(target).map((row) => [row.toolCallId, row.parentToolCallId])).toEqual([
          ['c1', null],
          ['c2', 'c1'],
        ]);
      });
    });

    describe('Stop marks', () => {
      it('claims active children whose run call existed at the Stop, once', () => {
        const { router, connection } = launched();
        router.onSessionUpdate(
          connection,
          notification('parent', 'tool_call'),
          agentCall('agent-2')
        );
        router.onSessionUpdate(connection, announcement('parent', 'child-2'), event('a2'));
        router.onSessionUpdate(connection, message('child-2', 'agent-2', 'parent'), event('m2'));
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child-2', { state: 'idle', stopReason: 'end_turn' }),
          event('i2')
        );

        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual([]);
      });

      it('cancels a run linked after the Stop when its call existed at the Stop', () => {
        const { target, router, connection } = launched({ link: false });
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'idle' }),
          event('idle')
        );
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual([]);
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('running'));

        router.onSessionUpdate(connection, message('child', 'agent', 'parent'), event('m'));

        expect(target.onChildStopDue).toHaveBeenCalledWith(
          'conversation-a',
          connection,
          expect.objectContaining({ childSessionId: 'child' })
        );
      });

      it('never claims a child launched by a call reported after the Stop', () => {
        const { target, router, connection } = launched();
        ids(router.requestStop(owner, 'conversation-a'));
        router.onSessionUpdate(
          connection,
          notification('parent', 'tool_call'),
          agentCall('agent-2')
        );
        router.onSessionUpdate(connection, announcement('parent', 'child-2'), event('a2'));
        router.onSessionUpdate(connection, message('child-2', 'agent-2', 'parent'), event('m2'));

        expect(target.onChildStopDue).not.toHaveBeenCalled();
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child-2']);
      });

      it('covers an active child with no known run call only at the Stop itself', () => {
        const { target, router, connection } = launched({ link: false });
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);
        router.onSessionUpdate(connection, announcement('parent', 'late'), event('late'));

        expect(target.onChildStopDue).not.toHaveBeenCalled();
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['late']);
      });

      it('lets a released claim be retried by a later Stop', () => {
        const { router } = launched();
        const [claim] = router.requestStop(owner, 'conversation-a');
        router.releaseChildCancel(owner, 'conversation-a', claim!);

        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);
      });

      it('keeps a running child that already has a claim from being claimed again until idle', () => {
        const { router, connection } = launched();
        ids(router.requestStop(owner, 'conversation-a'));
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'requires_action' }),
          event('r')
        );
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('running'));
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual([]);

        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'idle' }),
          event('i')
        );
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('running-again'));
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);
      });

      it('scopes marks to the conversation', () => {
        const { router, connection } = launched();
        router.register(owner, 'parent-b', 'conversation-b');
        router.onSessionUpdate(
          connection,
          notification('parent-b', 'tool_call'),
          agentCall('agent-b')
        );
        router.onSessionUpdate(connection, announcement('parent-b', 'child-b'), event('ab'));
        router.onSessionUpdate(connection, message('child-b', 'agent-b', 'parent-b'), event('mb'));

        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual(['child']);
      });
    });
  });
});

function announcement(
  parentSessionId: string,
  childSessionId: string,
  state: { state: 'running' | 'requires_action' | 'idle' | 'unknown'; stopReason?: string } = {
    state: 'running',
  }
): SessionNotification {
  return {
    sessionId: parentSessionId,
    update: {
      sessionUpdate: 'subagent_update',
      sessionId: childSessionId,
      state,
    } as SessionNotification['update'],
  };
}

function permission(sessionId: string) {
  return {
    sessionId,
    toolCall: { toolCallId: 'tool-1' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }],
  };
}

function targetSpy() {
  return {
    onSessionUpdate: vi.fn<SessionRouteTarget['onSessionUpdate']>(),
    onPermissionRequest: vi.fn<SessionRouteTarget['onPermissionRequest']>(),
    onCreateTerminal: vi.fn<SessionRouteTarget['onCreateTerminal']>(),
    onChildStopDue: vi.fn<SessionRouteTarget['onChildStopDue']>(),
    onChildSessionUpdate: vi.fn<SessionRouteTarget['onChildSessionUpdate']>(),
  };
}

function context(generation: number): AcpConnectionContext {
  return {
    key: 'claude:/repo',
    generation,
    providerId: 'claude',
    cwd: '/repo',
    env: {},
    normalize: vi.fn(),
  };
}

function notification(sessionId: string, sessionUpdate: string): SessionNotification {
  return {
    sessionId,
    update: { sessionUpdate } as SessionNotification['update'],
  };
}

function ids(claims: readonly { childSessionId: string }[]): string[] {
  return claims.map((claim) => claim.childSessionId);
}

function agentCall(
  toolCallId: string,
  parentToolCallId: string | null = null,
  agentId?: string
): NormalizedEvent {
  return {
    kind: 'subagent',
    toolCallId,
    title: 'Agent',
    status: 'pending',
    parentToolCallId,
    ...(agentId ? { agentId, background: true } : {}),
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

function tool(toolCallId: string, parentToolCallId: string | null): NormalizedEvent {
  return {
    kind: 'tool_call',
    toolCallId,
    title: 'Run',
    toolKind: 'execute',
    status: 'pending',
    parentToolCallId,
    diffs: [],
    locations: [],
  };
}

function event(id: string): NormalizedEvent {
  return { type: 'unknown', raw: { id } } as unknown as NormalizedEvent;
}
