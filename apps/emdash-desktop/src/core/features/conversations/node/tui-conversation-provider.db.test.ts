import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import type { TuiAgentStartInput } from '@emdash/core/runtimes/tui-agents/api';
import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlugin, listPlugins } from '@core/features/agents/api/node/plugin-registry';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import type { Conversation } from '@core/primitives/conversations/api';
import { sshConnections } from '@core/services/app-db/node/schema';
import { TuiConversationProvider } from './tui-conversation-provider';

/** They report a native session id and resume it by name. */
const NAMES_NATIVE_ID = ['kilocode', 'mimocode', 'opencode'];
/** Their resume always continues the latest session, whatever id it is given. */
const NEVER_NAMES_A_SESSION = ['bob', 'continue', 'devin', 'hermes', 'letta'];
const GUARDED = [...NAMES_NATIVE_ID, ...NEVER_NAMES_A_SESSION].sort();
const UNGUARDED = listPlugins()
  .map((plugin) => plugin.metadata.id)
  .filter((providerId) => !GUARDED.includes(providerId))
  .sort();
const NATIVE_ID: Record<string, string> = {
  amp: 'T-native',
  kilocode: 'ses_native',
  mimocode: 'ses_native',
  opencode: 'ses_native',
};
const nativeId = (providerId: string) =>
  NATIVE_ID[providerId] ?? '99999999-aaaa-4bbb-8ccc-dddddddddddd';

// The guard lists these providers by hand; the runtime finds them the same way before it respawns
// a crashed agent. A plugin whose resume command changes shows up here.
describe('resume commands that name no session', () => {
  const resumable = listPlugins()
    .filter((plugin) => plugin.capabilities.sessions.kind === 'resumable')
    .map((plugin) => plugin.metadata.id)
    .sort();
  const providersThatDo = (sessionId: (providerId: string) => string) =>
    resumable.filter((providerId) => {
      const { args, env } = getPlugin(providerId).behavior.prompt!.buildCommand({
        cli: 'agent',
        autoApprove: false,
        model: '',
        isResuming: true,
        sessionId: 'mine',
        providerSessionId: sessionId(providerId),
      });
      // Junie has no resume flag: its command is that of a new start.
      if (providerId === 'junie') return false;
      return ![...args, ...Object.values(env)].some((value) =>
        value.includes(sessionId(providerId))
      );
    });

  it('are those of the guarded providers without a native id', () => {
    expect(providersThatDo(() => 'mine')).toEqual(GUARDED);
  });

  it('are those of the providers that never name a session, whatever id they are given', () => {
    expect(providersThatDo(nativeId)).toEqual(NEVER_NAMES_A_SESSION);
  });
});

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

  /** Conversations that are no sibling of a local one in `/workspace`. */
  function registerStrangers(providerId: string): void {
    register('other-provider', 'claude');
    register('other-host', providerId, { taskId: 't2', sshConnectionId: 'ssh-1' });
    register('removed', providerId);
    createConversationRegistry(fixture.db).untrack(['removed'], '2026-01-01T00:00:00.000Z');
  }

  function expectFreshStart(): void {
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
    expect(resume).not.toHaveBeenCalled();
  }

  describe.each(NAMES_NATIVE_ID)('%s', (providerId) => {
    it.each([undefined, 'mine'])('starts fresh without a native id (%s)', async (sessionId) => {
      register('mine', providerId);
      register('sibling', providerId);
      await resumeMine(providerId, sessionId);
      expectFreshStart();
    });

    it('resumes its native id', async () => {
      register('mine', providerId);
      register('sibling', providerId);
      await resumeMine(providerId, 'ses_native');
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'ses_native' }));
      expect(startSession).not.toHaveBeenCalled();
    });
  });

  // No id makes these resume their own session: beside a sibling the latest one may be its.
  describe.each(NEVER_NAMES_A_SESSION)('%s', (providerId) => {
    it.each([undefined, 'mine', 'native'])(
      'starts fresh beside a sibling, whatever id it holds (%s)',
      async (sessionId) => {
        register('mine', providerId);
        register('sibling', providerId);
        await resumeMine(providerId, sessionId);
        expectFreshStart();
      }
    );
  });

  describe.each(GUARDED)('%s alone', (providerId) => {
    it('still continues when no sibling shares its folder', async () => {
      register('mine', providerId);
      registerStrangers(providerId);
      // Continue's latest session is the host's, so it is told apart below.
      if (providerId !== 'continue') {
        register('other-folder', providerId, { taskId: 't2', cwd: '/elsewhere' });
      }
      await resumeMine(providerId);
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'mine' }));
      expect(startSession).not.toHaveBeenCalled();
    });

    // Its task rows outlive the machine: still remote, but without a connection (set null).
    it('is not held back by a conversation of a deleted machine in the same path', async () => {
      register('mine', providerId);
      register('of-deleted-machine', providerId, { taskId: 't2', sshConnectionId: 'ssh-1' });
      fixture.sqlite.exec(`DELETE FROM ssh_connections WHERE id = 'ssh-1'`);
      expect(
        fixture.sqlite
          .prepare(
            `SELECT location, ssh_connection_id AS sshConnectionId, cwd, untracked_at AS untrackedAt
             FROM conversations WHERE id = 'of-deleted-machine'`
          )
          .get()
      ).toEqual({
        location: 'remote',
        sshConnectionId: null,
        cwd: '/workspace',
        untrackedAt: null,
      });

      await resumeMine(providerId);
      expect(resume).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'mine' }));
      expect(startSession).not.toHaveBeenCalled();
    });
  });

  // `cn --resume` reopens the latest session of the host, whatever folder it was started in.
  describe("continue, whose latest session is the host's", () => {
    it.each([
      { name: 'local', host: LOCAL_HOST_REF, sshConnectionId: null },
      { name: 'remote', host: hostRef('remote', 'ssh-1'), sshConnectionId: 'ssh-1' },
    ])('starts fresh beside one in another folder of the host ($name)', async (test) => {
      register('mine', 'continue', { sshConnectionId: test.sshConnectionId });
      register('other-folder', 'continue', {
        taskId: 't2',
        cwd: '/elsewhere',
        sshConnectionId: test.sshConnectionId,
      });
      await resumeMine('continue', undefined, test.host);
      expectFreshStart();
    });

    it('still resumes beside one on another host', async () => {
      register('mine', 'continue', { sshConnectionId: 'ssh-1' });
      register('local', 'continue', { taskId: 't2', cwd: '/elsewhere' });
      await resumeMine('continue', undefined, hostRef('remote', 'ssh-1'));
      expect(resume).toHaveBeenCalledOnce();
      expect(startSession).not.toHaveBeenCalled();
    });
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
    async function expectFreshStartOn(host: HostRef) {
      await resumeMine('opencode', undefined, host);
      expectFreshStart();
    }

    it.each([
      { name: 'local', host: LOCAL_HOST_REF, sshConnectionId: null },
      { name: 'remote', host: hostRef('remote', 'ssh-1'), sshConnectionId: 'ssh-1' },
    ])('one of another task in the same folder and host ($name)', async (test) => {
      register('mine', 'opencode', { sshConnectionId: test.sshConnectionId });
      register('sibling', 'opencode', { taskId: 't2', sshConnectionId: test.sshConnectionId });
      await expectFreshStartOn(test.host);
    });

    it('one of an archived task, whose session can still be the latest', async () => {
      fixture.sqlite.exec(`UPDATE tasks SET archived_at = '2026-01-01' WHERE id = 't2'`);
      register('mine', 'opencode');
      register('sibling', 'opencode', { taskId: 't2' });
      await expectFreshStartOn(LOCAL_HOST_REF);
    });

    // v1.2.0 to v1.2.6 imported every conversation as local and without a folder.
    it('one of the same remote task whose row has neither folder nor host', async () => {
      register('mine', 'opencode', { sshConnectionId: 'ssh-1' });
      register('sibling', 'opencode', { cwd: null });
      await expectFreshStartOn(hostRef('remote', 'ssh-1'));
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
