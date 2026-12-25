import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import type { Conversation } from '@core/primitives/conversations/api';
import { TuiConversationProvider } from './tui-conversation-provider';

describe.each(['opencode', 'mimocode'])('resuming %s without a native session id', (providerId) => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  const startSession = vi.fn(async () => ok({ outcome: 'started' }));
  const resume = vi.fn(async () => ok({ outcome: 'resumed' }));

  beforeEach(async () => {
    vi.clearAllMocks();
    fixture = await openFixture('empty');
    fixture.sqlite.exec(`
      INSERT INTO projects (id, name) VALUES ('p','Project');
      INSERT INTO tasks (id,project_id,name,status) VALUES ('t','p','Task','running');
      INSERT INTO tasks (id,project_id,name,status) VALUES ('t2','p','Other task','running');
    `);
    register('mine', 't', providerId);
  });

  afterEach(() => fixture.close());

  function register(id: string, taskId: string, provider: string): void {
    createConversationRegistry(fixture.db).register({
      id,
      projectId: 'p',
      taskId,
      title: id,
      provider,
      type: 'pty',
      location: 'local',
    });
  }

  function resumeMine(sessionId?: string) {
    const host = { type: 'local', id: 'local' } as const;
    const workspace = { workspaceId: 'w', projectId: 'p', host, path: '/workspace' };
    return new TuiConversationProvider(
      {
        host,
        tuiAgents: { startSession, resume } as never,
        projectId: 'p',
        taskId: 't',
        taskPath: '/workspace',
        launchContextSource: {
          resolve: async () => ok({ workspace, tmux: false, teamConfigBlocked: false, env: {} }),
        },
      },
      {
        db: fixture.db,
        getProviderConfig: async () => undefined,
        getTaskSettings: async () => ({ autoTrustWorktrees: false }),
        getTerminalColorEnv: async () => ({}),
        resolveSessionGitCredentials: async () => undefined,
      }
    ).ensureSession({
      conversation: {
        id: 'mine',
        projectId: 'p',
        taskId: 't',
        providerId,
        sessionId,
      } as Conversation,
      mode: 'resume',
    });
  }

  it('two conversations: one without a native id starts fresh', async () => {
    register('sibling', 't', providerId);
    await resumeMine();
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
    expect(resume).not.toHaveBeenCalled();
  });

  it('two conversations: one with a native id resumes it', async () => {
    register('sibling', 't', providerId);
    await resumeMine('ses_native');
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'ses_native' }));
  });

  it('a single conversation still continues', async () => {
    register('other-task', 't2', providerId);
    register('other-provider', 't', 'claude');
    register('removed', 't', providerId);
    createConversationRegistry(fixture.db).untrack(['removed'], '2026-01-01T00:00:00.000Z');
    await resumeMine();
    expect(resume).toHaveBeenCalledOnce();
    expect(startSession).not.toHaveBeenCalled();
  });
});
