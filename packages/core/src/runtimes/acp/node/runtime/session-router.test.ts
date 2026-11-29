import type { SessionNotification } from '@agentclientprotocol/sdk';
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedEvent } from '#runtimes/acp/api';
import type { AcpConnectionContext } from '#runtimes/acp/node/connection/source';
import { SessionRouter, type SessionRouteTarget } from './session-router';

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
      return { target, router, connection, warn };
    }

    function forwarded(target: ReturnType<typeof targetSpy>) {
      return target.onSessionUpdate.mock.calls.map(([conversationId, , params, ev]) => ({
        conversationId,
        sessionId: params.sessionId,
        toolCallId: 'toolCallId' in ev ? ev.toolCallId : undefined,
        parentToolCallId: 'parentToolCallId' in ev ? ev.parentToolCallId : undefined,
      }));
    }

    describe('nesting', () => {
      it('forwards child tool calls under the launching call and the parent session id', () => {
        const { target, router, connection } = launched();

        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', 'agent'));
        router.onSessionUpdate(
          connection,
          notification('child', 'tool_call_update'),
          toolUpdate('c1', 'agent')
        );

        expect(forwarded(target)).toEqual([
          {
            conversationId: 'conversation-a',
            sessionId: 'parent',
            toolCallId: 'c1',
            parentToolCallId: 'agent',
          },
          {
            conversationId: 'conversation-a',
            sessionId: 'parent',
            toolCallId: 'c1',
            parentToolCallId: 'agent',
          },
        ]);
      });

      it.each([
        ['no parent', null],
        ['an unknown parent', 'not-a-call'],
        ['a parent call that is not its launch', 'other-parent-call'],
      ])('attaches a child event with %s under the launching call', (_label, parent) => {
        const { target, router, connection } = launched();
        router.onSessionUpdate(
          connection,
          notification('parent', 'tool_call'),
          tool('other-parent-call', null)
        );
        target.onSessionUpdate.mockClear();

        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', parent));
        router.onSessionUpdate(
          connection,
          notification('child', 'tool_call_update'),
          toolUpdate('c1', null)
        );

        expect(forwarded(target).map((row) => row.parentToolCallId)).toEqual(['agent', 'agent']);
      });

      it('keeps deeper nesting under the child own calls', () => {
        const { target, router, connection } = launched();
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', 'agent'));
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c2', 'c1'));
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c3', 'c2'));

        expect(forwarded(target).map((row) => row.parentToolCallId)).toEqual(['agent', 'c1', 'c2']);
      });

      it('drops child tool events until the launching call is known', () => {
        const { target, router, connection, warn } = launched({ link: false });

        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', 'agent'));

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          'SessionManager: dropped child session update',
          expect.objectContaining({ childSessionId: 'child', launchCallId: null })
        );
      });

      it('takes the launching call from a launch result that names the child', () => {
        const { target, router, connection } = launched({ link: false });
        router.onSessionUpdate(
          connection,
          notification('parent', 'tool_call_update'),
          agentCall('agent', null, 'child')
        );
        target.onSessionUpdate.mockClear();

        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));

        expect(forwarded(target).map((row) => row.parentToolCallId)).toEqual(['agent']);
      });

      it('ignores a message to the child that the parent did not send', () => {
        const { target, router, connection } = launched({ link: false });
        router.onSessionUpdate(connection, message('child', 'agent', 'someone-else'), event('m'));

        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', 'agent'));

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
      });

      it('drops a nested subagent, a call the parent owns, and a call another child of the conversation owns', () => {
        const { target, router, connection } = launched();
        router.onSessionUpdate(
          connection,
          notification('parent', 'tool_call'),
          agentCall('agent-2')
        );
        router.onSessionUpdate(connection, announcement('parent', 'child-2'), event('a2'));
        router.onSessionUpdate(connection, message('child-2', 'agent-2', 'parent'), event('m2'));
        router.onSessionUpdate(
          connection,
          notification('child-2', 'tool_call'),
          tool('shared', null)
        );
        target.onSessionUpdate.mockClear();

        router.onSessionUpdate(
          connection,
          notification('child', 'tool_call'),
          agentCall('nested', 'agent')
        );
        router.onSessionUpdate(
          connection,
          notification('child', 'tool_call_update'),
          toolUpdate('agent', null)
        );
        router.onSessionUpdate(
          connection,
          notification('child', 'tool_call'),
          tool('shared', null)
        );

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
      });

      it('lets sibling conversations on one connection use the same child call id', () => {
        const { target, router, connection } = launched();
        router.register(owner, 'parent-b', 'conversation-b');
        router.onSessionUpdate(
          connection,
          notification('parent-b', 'tool_call'),
          agentCall('agent-b')
        );
        router.onSessionUpdate(connection, announcement('parent-b', 'child-b'), event('ab'));
        router.onSessionUpdate(connection, message('child-b', 'agent-b', 'parent-b'), event('mb'));
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('same', null));
        target.onSessionUpdate.mockClear();

        router.onSessionUpdate(
          connection,
          notification('child-b', 'tool_call'),
          tool('same', null)
        );

        expect(forwarded(target)).toEqual([
          {
            conversationId: 'conversation-b',
            sessionId: 'parent-b',
            toolCallId: 'same',
            parentToolCallId: 'agent-b',
          },
        ]);
      });

      it('drops child updates that would act on the parent turn or session state', () => {
        const { target, router, connection } = launched();

        for (const kind of [
          'agent_message_chunk',
          'agent_thought_chunk',
          'user_message_chunk',
          'usage_update',
          'config_option_update',
          'available_commands_update',
          'current_mode_update',
          'session_info_update',
          'plan',
          'session_message',
          'subagent_update',
        ]) {
          router.onSessionUpdate(connection, notification('child', kind), event(kind));
        }

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
      });

      it('bounds the calls remembered per child', () => {
        const { target, router, connection } = launched();
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('first', null));
        for (let i = 0; i < 600; i++) {
          router.onSessionUpdate(
            connection,
            notification('child', 'tool_call'),
            tool(`c${i}`, null)
          );
        }
        target.onSessionUpdate.mockClear();

        // 'first' was dropped from the child's own calls, so it no longer counts as a parent.
        router.onSessionUpdate(
          connection,
          notification('child', 'tool_call'),
          tool('late', 'first')
        );

        expect(forwarded(target).map((row) => row.parentToolCallId)).toEqual(['agent']);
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
            sessionId: 'parent',
            toolCallId: 'c1',
            parentToolCallId: 'agent',
          },
        ]);
      });

      it('binds a child to the announcing connection only', () => {
        const { target, router } = launched();

        router.onSessionUpdate(context(2), notification('child', 'tool_call'), tool('c1', null));

        expect(target.onSessionUpdate).not.toHaveBeenCalled();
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

      it('keeps a child with its owner while another conversation loads, even if the load names it', async () => {
        const { target, router, connection } = launched();
        target.onCreateTerminal.mockResolvedValue({ terminalId: 't1' });
        target.onPermissionRequest.mockResolvedValue({
          outcome: { outcome: 'selected', optionId: 'allow' },
        });
        const endLoad = router.beginLoad(owner, 'child', 'conversation-b');

        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));
        await router.onPermissionRequest(connection, permission('child'));
        await router.onCreateTerminal(connection, { sessionId: 'child', command: 'ls' });
        endLoad();
        router.unregister(owner, 'conversation-b');
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c2', null));

        expect(target.onSessionUpdate.mock.calls.map(([id]) => id)).toEqual([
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
        target.onSessionUpdate.mockClear();

        replay(router, connection, owner, 'parent');

        expect(forwarded(target).filter((row) => row.toolCallId === 'c1')).toEqual([
          {
            conversationId: 'conversation-a',
            sessionId: 'parent',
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
        target.onSessionUpdate.mockClear();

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

    describe('replayed child events before the link (third review, item 4)', () => {
      it('holds a replayed child events until its link, then forwards them in order', () => {
        const target = targetSpy();
        const router = new SessionRouter(target, noopLogger);
        const connection = context(1);
        const endLoad = router.beginLoad(owner, 'parent', 'conversation-a');
        router.onSessionUpdate(connection, notification('parent', 'tool_call'), agentCall('agent'));
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('a'));
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c1', null));
        router.onSessionUpdate(connection, notification('child', 'tool_call'), tool('c2', 'c1'));
        target.onSessionUpdate.mockClear();

        router.onSessionUpdate(connection, message('child', 'agent', 'parent'), event('late-link'));
        endLoad();

        expect(forwarded(target).map((row) => [row.toolCallId, row.parentToolCallId])).toEqual([
          ['c1', 'agent'],
          ['c2', 'c1'],
        ]);
      });

      it('drops held events when the load ends without a link, and holds at most 256', () => {
        const warn = vi.fn();
        const target = targetSpy();
        const router = new SessionRouter(target, { ...noopLogger, warn });
        const connection = context(1);
        const endLoad = router.beginLoad(owner, 'parent', 'conversation-a');
        router.onSessionUpdate(connection, announcement('parent', 'child'), event('a'));
        for (let i = 0; i < 300; i++) {
          router.onSessionUpdate(
            connection,
            notification('child', 'tool_call'),
            tool(`c${i}`, null)
          );
        }
        endLoad();
        target.onSessionUpdate.mockClear();
        router.onSessionUpdate(connection, notification('parent', 'tool_call'), agentCall('agent'));
        router.onSessionUpdate(connection, message('child', 'agent', 'parent'), event('link'));

        expect(target.onSessionUpdate).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith(
          'SessionManager: dropped child updates held for a link that never came',
          expect.objectContaining({ count: 256 })
        );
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
  state: { state: 'running' | 'requires_action' | 'idle'; stopReason?: string } = {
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

function toolUpdate(toolCallId: string, parentToolCallId: string | null): NormalizedEvent {
  return { kind: 'tool_update', toolCallId, status: 'in_progress', parentToolCallId };
}

function event(id: string): NormalizedEvent {
  return { type: 'unknown', raw: { id } } as unknown as NormalizedEvent;
}
