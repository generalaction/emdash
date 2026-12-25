import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import type { TuiAgentStartInput } from '@emdash/core/runtimes/tui-agents/api';
import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listPlugins } from '@core/features/agents/api/node/plugin-registry';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import type { Conversation } from '@core/primitives/conversations/api';
import { sshConnections } from '@core/services/app-db/node/schema';
import { TuiConversationProvider } from './tui-conversation-provider';

const GUARDED = ['mimocode', 'opencode'];
/** Their resume always continues the latest session in the folder, whatever id it is given. */
const ALWAYS_LATEST = ['bob', 'continue', 'devin', 'hermes', 'kilocode', 'letta'];
const UNGUARDED = listPlugins()
  .map((plugin) => plugin.metadata.id)
  .filter((providerId) => !GUARDED.includes(providerId))
  .sort();

describe('resuming beside another conversation', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  const startSession = vi.fn(async (_input: TuiAgentStartInput) => ok({ outcome: 'started' }));
  const resume = vi.fn(async (_input: TuiAgentStartInput) => ok({ outcome: 'resumed' }));

  beforeEach(async () => {
    vi.clearAllMocks();
    fixture = await openFixture('empty');
    fixture.sqlite.exec(`
      INSERT INTO projects (id, name) VALUES ('p','Project');
      INSERT INTO tasks (id,project_id,name,status) VALUES ('t','p','Task','running');
      INSERT INTO tasks (id,project_id,name,status) VALUES ('t2','p','Other task','running');
    `);
    fixture.db
      .insert(sshConnections)
      .values({ id: 'ssh-1', name: 'Server', host: 'test-host', username: 'test' })
      .run();
  });

  afterEach(() => fixture.close());

  function register(
    id: string,
    provider: string,
    {
      taskId = 't',
      cwd = '/workspace',
      sshConnectionId = null,
    }: { taskId?: string; cwd?: string | null; sshConnectionId?: string | null } = {}
  ): void {
    createConversationRegistry(fixture.db).register({
      id,
      projectId: 'p',
      taskId,
      title: id,
      provider,
      type: 'pty',
      cwd,
      location: sshConnectionId ? 'remote' : 'local',
      sshConnectionId,
    });
  }

  function resumeMine(providerId: string, sessionId?: string, host: HostRef = LOCAL_HOST_REF) {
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

  describe.each(GUARDED)('%s', (providerId) => {
    it.each([undefined, 'mine'])('starts fresh without a native id (%s)', async (sessionId) => {
      register('mine', providerId);
      register('sibling', providerId);
      await resumeMine(providerId, sessionId);
      expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
      expect(resume).not.toHaveBeenCalled();
    });

    it('resumes its native id', async () => {
      register('mine', providerId);
      register('sibling', providerId);
      await resumeMine(providerId, 'ses_native');
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'ses_native' }));
      expect(startSession).not.toHaveBeenCalled();
    });

    it('still continues when no sibling shares its folder', async () => {
      register('mine', providerId);
      register('other-provider', 'claude');
      register('other-folder', providerId, { taskId: 't2', cwd: '/elsewhere' });
      register('other-host', providerId, { taskId: 't2', sshConnectionId: 'ssh-1' });
      register('removed', providerId);
      createConversationRegistry(fixture.db).untrack(['removed'], '2026-01-01T00:00:00.000Z');
      await resumeMine(providerId);
      expect(resume).toHaveBeenCalledOnce();
      expect(startSession).not.toHaveBeenCalled();
    });
  });

  // Guarding these would lose their resume completely: no id makes them resume their own session.
  it.each(
    ALWAYS_LATEST.flatMap((providerId) => [
      { providerId, sessionId: undefined },
      { providerId, sessionId: 'native' },
    ])
  )('$providerId still resumes (native id: $sessionId)', async ({ providerId, sessionId }) => {
    register('mine', providerId);
    register('sibling', providerId);
    await resumeMine(providerId, sessionId);
    expect(resume).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: sessionId ?? 'mine' })
    );
    expect(startSession).not.toHaveBeenCalled();
  });

  it.each(UNGUARDED)('makes no difference to %s', async (providerId) => {
    const calls = () => ({ start: startSession.mock.calls, resume: resume.mock.calls });
    register('mine', providerId);
    await resumeMine(providerId);
    await resumeMine(providerId, 'native');
    const alone = structuredClone(calls());
    vi.clearAllMocks();

    register('sibling', providerId);
    await resumeMine(providerId);
    await resumeMine(providerId, 'native');
    expect(calls()).toEqual(alone);
  });

  describe('counts as a sibling', () => {
    async function expectFreshStart(host: HostRef) {
      await resumeMine('opencode', undefined, host);
      expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
      expect(resume).not.toHaveBeenCalled();
    }

    it.each([
      { name: 'local', host: LOCAL_HOST_REF, sshConnectionId: null },
      { name: 'remote', host: hostRef('remote', 'ssh-1'), sshConnectionId: 'ssh-1' },
    ])('one of another task in the same folder and host ($name)', async (test) => {
      register('mine', 'opencode', { sshConnectionId: test.sshConnectionId });
      register('sibling', 'opencode', { taskId: 't2', sshConnectionId: test.sshConnectionId });
      await expectFreshStart(test.host);
    });

    it('one of an archived task, whose session can still be the latest', async () => {
      fixture.sqlite.exec(`UPDATE tasks SET archived_at = '2026-01-01' WHERE id = 't2'`);
      register('mine', 'opencode');
      register('sibling', 'opencode', { taskId: 't2' });
      await expectFreshStart(LOCAL_HOST_REF);
    });

    // v1.2.0 to v1.2.6 imported every conversation as local and without a folder.
    it('one of the same remote task whose row has neither folder nor host', async () => {
      register('mine', 'opencode', { sshConnectionId: 'ssh-1' });
      register('sibling', 'opencode', { cwd: null });
      await expectFreshStart(hostRef('remote', 'ssh-1'));
    });
  });

  it('does not count a row without a folder from another task', async () => {
    register('mine', 'opencode');
    register('other-task', 'opencode', { taskId: 't2', cwd: null });
    await resumeMine('opencode');
    expect(resume).toHaveBeenCalledOnce();
    expect(startSession).not.toHaveBeenCalled();
  });
});
