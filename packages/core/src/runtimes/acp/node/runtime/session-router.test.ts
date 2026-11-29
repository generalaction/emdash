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

    function announced() {
      const target = targetSpy();
      const router = new SessionRouter(target, noopLogger);
      const connection = context(1);
      router.register(owner, 'parent', 'conversation-a');
      router.onSessionUpdate(connection, announcement('parent', 'child'), event('announce'));
      target.onSessionUpdate.mockClear();
      return { target, router, connection };
    }

    it('routes the child tool calls into the parent conversation under the parent session id', () => {
      const { target, router, connection } = announced();

      router.onSessionUpdate(connection, notification('child', 'tool_call'), event('child-call'));
      router.onSessionUpdate(
        connection,
        notification('child', 'tool_call_update'),
        event('child-update')
      );

      expect(target.onSessionUpdate).toHaveBeenCalledTimes(2);
      for (const [conversationId, , params] of target.onSessionUpdate.mock.calls) {
        expect(conversationId).toBe('conversation-a');
        expect(params.sessionId).toBe('parent');
      }
    });

    it('drops child updates that would act on the parent turn or session state', () => {
      const { target, router, connection } = announced();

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

    it('routes a child permission request to the parent conversation', async () => {
      const { target, router, connection } = announced();
      target.onPermissionRequest.mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'allow' },
      });

      const response = await router.onPermissionRequest(connection, permission('child'));

      expect(target.onPermissionRequest).toHaveBeenCalledOnce();
      expect(target.onPermissionRequest.mock.calls[0][0]).toBe('conversation-a');
      expect(response).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    });

    it('rejects an announcement that names a session already registered on any connection', () => {
      const target = targetSpy();
      const warn = vi.fn();
      const router = new SessionRouter(target, { ...noopLogger, warn });
      const connection = context(1);
      router.register(owner, 'parent', 'conversation-a');
      router.register('codex:/repo:1', 'other-session', 'conversation-b');

      router.onSessionUpdate(connection, announcement('parent', 'other-session'), event('a'));
      target.onSessionUpdate.mockClear();
      router.onSessionUpdate(connection, notification('other-session', 'tool_call'), event('b'));

      expect(warn).toHaveBeenCalledWith(
        'SessionManager: rejected child session announcement for a known sessionId',
        expect.objectContaining({ childSessionId: 'other-session' })
      );
      expect(target.onSessionUpdate).not.toHaveBeenCalled();
    });

    it('never rebinds a child to a different parent', () => {
      const { target, router, connection } = announced();
      router.register(owner, 'second-parent', 'conversation-b');

      router.onSessionUpdate(connection, announcement('second-parent', 'child'), event('again'));
      target.onSessionUpdate.mockClear();
      router.onSessionUpdate(connection, notification('child', 'tool_call'), event('call'));

      expect(target.onSessionUpdate).toHaveBeenCalledOnce();
      expect(target.onSessionUpdate.mock.calls[0][0]).toBe('conversation-a');
      expect(target.onSessionUpdate.mock.calls[0][2].sessionId).toBe('parent');
    });

    it('binds a child to the announcing connection only', () => {
      const { target, router } = announced();

      router.onSessionUpdate(context(2), notification('child', 'tool_call'), event('other-gen'));

      expect(target.onSessionUpdate).not.toHaveBeenCalled();
    });

    it('removes child routes when the parent conversation is unregistered', () => {
      const { target, router, connection } = announced();

      router.unregister(owner, 'conversation-a');
      router.register(owner, 'parent', 'conversation-a');
      router.onSessionUpdate(connection, notification('child', 'tool_call'), event('stale'));

      expect(target.onSessionUpdate).not.toHaveBeenCalled();
    });

    it('lists the active child sessions of one conversation on one generation', () => {
      const { router, connection } = announced();
      router.register(owner, 'other-parent', 'conversation-b');
      router.onSessionUpdate(connection, announcement('other-parent', 'other-child'), event('b'));

      expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual(['child']);
      expect(router.activeChildSessionIds(owner, 'conversation-b')).toEqual(['other-child']);
      expect(router.activeChildSessionIds('claude:/repo:2', 'conversation-a')).toEqual([]);
      router.unregister(owner, 'conversation-a');
      expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual([]);
    });

    it('stops listing a child the parent reported idle, and keeps routing its updates', () => {
      const { target, router, connection } = announced();
      router.onSessionUpdate(
        connection,
        announcement('parent', 'child', { state: 'idle', stopReason: 'end_turn' }),
        event('ended')
      );

      expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual([]);
      target.onSessionUpdate.mockClear();
      router.onSessionUpdate(connection, notification('child', 'tool_call_update'), event('late'));
      expect(target.onSessionUpdate).toHaveBeenCalledOnce();

      router.onSessionUpdate(connection, announcement('parent', 'child'), event('resumed'));
      expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual(['child']);
    });

    it('leaves the activity unchanged for a metadata-only announcement', () => {
      const { router, connection } = announced();
      const metadataOnly = (): SessionNotification => ({
        sessionId: 'parent',
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: 'child',
          title: 'general-purpose',
        } as unknown as SessionNotification['update'],
      });
      router.onSessionUpdate(
        connection,
        announcement('parent', 'child', { state: 'idle', stopReason: 'end_turn' }),
        event('ended')
      );
      router.onSessionUpdate(connection, metadataOnly(), event('metadata'));

      expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual([]);
    });

    it('keeps a child that waits on the user active', () => {
      const { router, connection } = announced();
      router.onSessionUpdate(
        connection,
        announcement('parent', 'child', { state: 'requires_action' }),
        event('waiting')
      );

      expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual(['child']);
    });

    it('does not let another parent change the activity of a bound child', () => {
      const { router, connection } = announced();
      router.register(owner, 'other-parent', 'conversation-b');
      router.onSessionUpdate(
        connection,
        announcement('other-parent', 'child', { state: 'idle', stopReason: 'end_turn' }),
        event('foreign')
      );

      expect(router.activeChildSessionIds(owner, 'conversation-a')).toEqual(['child']);
    });

    it('removes child routes when the process generation is invalidated', () => {
      const { target, router, connection } = announced();

      router.invalidate(owner);
      router.onSessionUpdate(connection, notification('child', 'tool_call'), event('stale'));

      expect(target.onSessionUpdate).not.toHaveBeenCalled();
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

function event(id: string): NormalizedEvent {
  return { type: 'unknown', raw: { id } } as unknown as NormalizedEvent;
}
