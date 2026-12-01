import type { SessionNotification } from '@agentclientprotocol/sdk';
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import type { AcpConnectionContext } from '#runtimes/acp/node/connection/source';
import { CHILD_SESSION_LIMIT, SessionRouter, type SessionRouteTarget } from './session-router';

describe('SessionRouter', () => {
  it('drops unknown updates instead of retaining them for a later registration', () => {
    const target = targetSpy();
    const router = new SessionRouter(target, noopLogger);
    const connection = context(1);
    const owner = 'claude:/repo:1';

    router.onSessionUpdate(connection, notification('late', 'first'), event('first'));
    router.register(owner, 'late', 'conversation-a');

    expect(target.onSessionUpdate).not.toHaveBeenCalled();
  });

  it('routes the requested and rebound session ids during one scoped load', () => {
    const target = targetSpy();
    const router = new SessionRouter(target, noopLogger);
    const connection = context(1);
    const endLoad = router.beginLoad('claude:/repo:1', 'requested', 'conversation-a');

    router.onSessionUpdate(connection, notification('requested', 'first'), event('first'));
    router.onSessionUpdate(connection, notification('rebound', 'first'), event('first'));

    expect(target.onSessionUpdate).toHaveBeenCalledTimes(2);
    expect(target.onSessionUpdate.mock.calls.map(([, , params]) => params.sessionId)).toEqual([
      'requested',
      'rebound',
    ]);

    endLoad();
    router.onSessionUpdate(connection, notification('unknown', 'after'), event('after'));
    expect(target.onSessionUpdate).toHaveBeenCalledTimes(2);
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
        expect(ids(router.requestStop(owner, 'conversation-a'))).toEqual([]);
      });

      it('removes child routes when the process generation is invalidated', () => {
        const { target, router, connection } = launched();

        router.invalidate(owner);
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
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

    describe('child route cap', () => {
      it('evicts the oldest settled child first and retires its id', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');

        // Announce two children running, then settle child-1 before child-0 so child-1 is oldest settled.
        router.onSessionUpdate(connection, announcement('parent', 'child-0'), event('a0'));
        router.onSessionUpdate(connection, announcement('parent', 'child-1'), event('a1'));
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child-1', { state: 'idle' }),
          event('i1')
        );
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child-0', { state: 'idle' }),
          event('i0')
        );

        // Fill the remaining slots up to the cap with settled children.
        for (let i = 2; i < CHILD_SESSION_LIMIT; i++) {
          router.onSessionUpdate(
            connection,
            announcement('parent', `child-${i}`, { state: 'idle' }),
            event(`i${i}`)
          );
        }

        // One more child pushes over the cap and evicts child-1 (oldest settled), keeping child-0.
        router.onSessionUpdate(connection, announcement('parent', 'child-extra'), event('extra'));
        target.onChildSessionUpdate.mockClear();

        router.onSessionUpdate(connection, notification('child-1', 'chunk'), event('u1'));
        router.onSessionUpdate(connection, notification('child-0', 'chunk'), event('u0'));
        expect(target.onChildSessionUpdate).toHaveBeenCalledTimes(1);
        expect(target.onChildSessionUpdate.mock.calls[0]?.[1]).toBe('child-0');

        // Evicted child-1 is retired: another conversation cannot register it, same conversation can reclaim it.
        expect(router.register(owner, 'child-1', 'conversation-b')).toBe(false);
        router.onSessionUpdate(connection, announcement('parent', 'child-1'), event('reclaim'));
        router.onSessionUpdate(connection, notification('child-1', 'chunk'), event('u1-reclaimed'));
        expect(target.onChildSessionUpdate).toHaveBeenCalledTimes(2);
        expect(target.onChildSessionUpdate.mock.calls[1]?.[1]).toBe('child-1');
      });

      it('never evicts running children and trims once a child settles', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');

        for (let i = 0; i <= CHILD_SESSION_LIMIT; i++) {
          router.onSessionUpdate(connection, announcement('parent', `run-${i}`), event(`r${i}`));
        }
        expect(router.activeChildSessionIds(owner, 'conversation-a')).toHaveLength(
          CHILD_SESSION_LIMIT + 1
        );

        // Settling run-0 brings the count back to the cap by evicting run-0 without dropping any running child.
        router.onSessionUpdate(
          connection,
          announcement('parent', 'run-0', { state: 'idle' }),
          event('idle-0')
        );
        expect(router.activeChildSessionIds(owner, 'conversation-a')).toHaveLength(
          CHILD_SESSION_LIMIT
        );
        target.onChildSessionUpdate.mockClear();
        router.onSessionUpdate(connection, notification('run-0', 'chunk'), event('late-0'));
        router.onSessionUpdate(connection, notification('run-1', 'chunk'), event('live-1'));
        expect(target.onChildSessionUpdate).toHaveBeenCalledTimes(1);
        expect(target.onChildSessionUpdate.mock.calls[0]?.[1]).toBe('run-1');
      });

      it('keeps idle ancestors routable while a nested descendant is running', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');
        const announce = (parent: string, child: string, state: 'idle' | 'running') =>
          router.onSessionUpdate(connection, announcement(parent, child, { state }), event(child));

        announce('parent', 'child', 'running');
        announce('child', 'grandchild', 'running');
        announce('grandchild', 'leaf', 'running');
        announce('parent', 'child', 'idle');
        announce('child', 'grandchild', 'idle');
        for (let i = 0; i < CHILD_SESSION_LIMIT - 2; i++) {
          announce('parent', `filler-${i}`, 'idle');
        }

        announce('grandchild', 'leaf', 'idle');
        expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual([]);
        router.onSessionUpdate(connection, notification('filler-0', 'chunk'), event('late'));
        expect(target.onChildSessionUpdate.mock.calls.map(([, id]) => id)).not.toContain(
          'filler-0'
        );
      });

      it.each(['new task', 'foreground chunk', 'subagent tool start'] as const)(
        'protects a child after a %s arrives before its running announcement',
        (activity) => {
          const target = targetSpy();
          const router = new SessionRouter(target, noopLogger);
          const connection = context(1);
          router.register(owner, 'parent', 'conversation-a');
          router.onSessionUpdate(
            connection,
            announcement('parent', 'child', { state: 'idle' }),
            event('idle')
          );
          for (let i = 1; i < CHILD_SESSION_LIMIT; i++) {
            router.onSessionUpdate(
              connection,
              announcement('parent', `filler-${i}`, { state: 'idle' }),
              event('filler')
            );
          }
          if (activity === 'new task') {
            router.onSessionUpdate(
              connection,
              message('child', 'new-task', 'parent'),
              event('task')
            );
          } else if (activity === 'subagent tool start') {
            // Claude Agent calls reach the router as subagent tool events.
            router.onSessionUpdate(connection, notification('child', 'tool_call'), {
              kind: 'subagent',
              toolCallId: 'agent-call',
              title: 'Agent',
              status: 'pending',
              parentToolCallId: null,
            });
          } else {
            router.onSessionUpdate(connection, notification('child', 'agent_message_chunk'), {
              kind: 'message',
              role: 'assistant',
              messageId: 'resume',
              text: 'Working again',
            });
          }
          router.onSessionUpdate(connection, announcement('parent', 'extra'), event('extra'));

          target.onChildSessionUpdate.mockClear();
          router.onSessionUpdate(connection, notification('child', 'chunk'), event('live'));
          expect(target.onChildSessionUpdate).toHaveBeenCalledOnce();
        }
      );

      it('keeps a route when a child asks permission before its running announcement', async () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child', { state: 'idle' }),
          event('idle')
        );
        for (let i = 1; i < CHILD_SESSION_LIMIT; i++) {
          router.onSessionUpdate(
            connection,
            announcement('parent', `filler-${i}`, { state: 'idle' }),
            event('filler')
          );
        }
        target.onPermissionRequest.mockResolvedValue({ outcome: { outcome: 'cancelled' } });
        await router.onPermissionRequest(connection, permission('child'));
        router.onSessionUpdate(connection, announcement('parent', 'extra'), event('extra'));

        router.onSessionUpdate(connection, notification('child', 'chunk'), event('live'));
        expect(target.onChildSessionUpdate).toHaveBeenCalledOnce();
      });

      it('drops duplicate idle announcements for an evicted child without displacing another route', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');

        for (let i = 0; i <= CHILD_SESSION_LIMIT; i++) {
          router.onSessionUpdate(
            connection,
            announcement('parent', `child-${i}`, { state: 'idle' }),
            event('idle')
          );
        }
        router.onSessionUpdate(
          connection,
          announcement('parent', 'child-0', { state: 'idle' }),
          event('duplicate')
        );
        router.onSessionUpdate(connection, notification('child-0', 'chunk'), event('late'));
        router.onSessionUpdate(connection, notification('child-1', 'chunk'), event('retained'));

        expect(target.onChildSessionUpdate.mock.calls.map(([, id]) => id)).toEqual(['child-1']);
      });

      it('keeps a retired child protected after an unrelated replay of the same conversation', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');
        const idle = (i: number) =>
          router.onSessionUpdate(
            connection,
            announcement('parent', `child-${i}`, { state: 'idle' }),
            event('idle')
          );
        for (let i = 0; i <= CHILD_SESSION_LIMIT; i++) idle(i);
        router.beginLoad(owner, 'parent', 'conversation-a')();
        idle(0);
        router.onSessionUpdate(connection, notification('child-0', 'chunk'), event('late'));
        expect(target.onChildSessionUpdate).not.toHaveBeenCalled();

        const endLoad = router.beginLoad(owner, 'parent', 'conversation-a');
        idle(0);
        router.onSessionUpdate(connection, notification('child-0', 'chunk'), event('replayed'));
        endLoad();
        expect(target.onChildSessionUpdate).toHaveBeenCalledOnce();
      });

      it('does not link a resumed route to a launch result reported after eviction', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent', 'conversation-a');
        for (let i = 0; i <= CHILD_SESSION_LIMIT; i++) {
          router.onSessionUpdate(
            connection,
            announcement('parent', `child-${i}`, { state: 'idle' }),
            event('idle')
          );
        }
        router.onSessionUpdate(
          connection,
          notification('parent', 'tool_call_update'),
          agentCall('old-launch', null, 'child-0')
        );
        expect(router.requestStop(owner, 'conversation-a')).toEqual([]);
        router.onSessionUpdate(connection, announcement('parent', 'child-0'), event('new-run'));
        expect(target.onChildStopDue).not.toHaveBeenCalled();
      });

      it('trims metadata-only child routes when their replay ends', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        const endLoad = router.beginLoad(owner, 'parent', 'conversation-a');
        for (let i = 0; i <= CHILD_SESSION_LIMIT; i++) {
          router.onSessionUpdate(
            connection,
            {
              sessionId: 'parent',
              update: { sessionUpdate: 'subagent_update', sessionId: `child-${i}` },
            },
            event('replay')
          );
        }
        endLoad();

        expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual([]);
        router.onSessionUpdate(connection, notification('child-0', 'chunk'), event('evicted'));
        router.onSessionUpdate(connection, notification('child-1', 'chunk'), event('retained'));
        expect(target.onChildSessionUpdate.mock.calls.map(([, id]) => id)).toEqual(['child-1']);
      });

      it('counts nested children toward their conversation cap without affecting other conversations', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        router.register(owner, 'parent-a', 'conversation-a');
        router.register(owner, 'parent-b', 'conversation-b');

        router.onSessionUpdate(
          connection,
          announcement('parent-b', 'other-settled', { state: 'idle' }),
          event('ob')
        );
        router.onSessionUpdate(connection, announcement('parent-a', 'root-child'), event('rc'));
        for (let i = 0; i < CHILD_SESSION_LIMIT - 1; i++) {
          router.onSessionUpdate(
            connection,
            announcement('root-child', `nested-${i}`, { state: 'idle' }),
            event(`n${i}`)
          );
        }
        // One more nested child exceeds conversation-a's cap and evicts nested-0, not other-settled.
        router.onSessionUpdate(
          connection,
          announcement('root-child', 'nested-extra'),
          event('n-extra')
        );
        target.onChildSessionUpdate.mockClear();

        router.onSessionUpdate(connection, notification('nested-0', 'chunk'), event('un0'));
        router.onSessionUpdate(connection, notification('other-settled', 'chunk'), event('uob'));
        expect(target.onChildSessionUpdate).toHaveBeenCalledTimes(1);
        expect(target.onChildSessionUpdate.mock.calls[0]?.[1]).toBe('other-settled');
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
