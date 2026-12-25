import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import type { TuiAgentStartInput } from '@emdash/core/runtimes/tui-agents/api';
import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlugin, listPlugins } from '@core/features/agents/api/node/plugin-registry';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import type { Conversation } from '@core/primitives/conversations/api';
import { sshConnections } from '@core/services/app-db/node/schema';
import { resumesLatestSession, TuiConversationProvider } from './tui-conversation-provider';

const resumable = listPlugins()
  .filter((plugin) => plugin.capabilities.sessions.kind === 'resumable')
  .map((plugin) => plugin.metadata.id)
  .sort();
const NATIVE_ID: Record<string, string> = {
  amp: 'T-native',
  mimocode: 'ses_native',
  opencode: 'ses_native',
};
const nativeId = (providerId: string) =>
  NATIVE_ID[providerId] ?? '99999999-aaaa-4bbb-8ccc-dddddddddddd';

describe('resumesLatestSession', () => {
  const providersThatDo = (sessionId: (providerId: string) => string) =>
    resumable.filter((providerId) =>
      resumesLatestSession({ id: 'mine', providerId } as Conversation, sessionId(providerId))
    );

  // Nothing depends on these lists: they show which providers the check in the commands finds.
  it('finds the providers that continue the latest session without a native id', () => {
    expect(providersThatDo(() => 'mine')).toEqual([
      'bob',
      'continue',
      'devin',
      'hermes',
      'kilocode',
      'letta',
      'mimocode',
      'opencode',
    ]);
  });

  it('finds the providers that do so whatever id they are given', () => {
    expect(providersThatDo(nativeId)).toEqual([
      'bob',
      'continue',
      'devin',
      'hermes',
      'kilocode',
      'letta',
    ]);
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
    { taskId = 't', cwd = '/workspace', sshConnectionId = null as string | null } = {}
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

  it.each(
    resumable.flatMap((providerId) => [
      { providerId, id: 'no native id', sessionId: 'mine' },
      { providerId, id: 'a native id', sessionId: nativeId(providerId) },
    ])
  )('$providerId with $id never resumes an unnamed session', async ({ providerId, sessionId }) => {
    register('mine', providerId);
    register('sibling', providerId);
    await resumeMine(providerId, sessionId);

    expect(startSession.mock.calls.length + resume.mock.calls.length).toBe(1);
    const input = resume.mock.calls[0]?.[0];
    if (!input) return;
    // As the runtime builds it (promptCommandContext).
    const { args } = getPlugin(providerId).behavior.prompt!.buildCommand({
      cli: 'agent',
      autoApprove: false,
      model: '',
      isResuming: true,
      sessionId: input.conversationId,
      providerSessionId: input.sessionId ?? undefined,
    });
    // Junie has no resume flag: its command is that of a new start.
    if (providerId === 'junie') expect(args).toEqual([]);
    else expect(args.join(' ')).toContain(sessionId);
  });

  it.each(['devin', 'opencode', 'letta'])('a single %s conversation still resumes', async (id) => {
    register('mine', id);
    register('other-provider', 'claude');
    register('other-folder', id, { taskId: 't2', cwd: '/elsewhere' });
    register('other-host', id, { taskId: 't2', sshConnectionId: 'ssh-1' });
    register('removed', id);
    createConversationRegistry(fixture.db).untrack(['removed'], '2026-01-01T00:00:00.000Z');
    await resumeMine(id);
    expect(resume).toHaveBeenCalledOnce();
    expect(startSession).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'another task in the same folder', taskId: 't2' },
    { name: 'a remote host', sshConnectionId: 'ssh-1' },
    { name: 'a row without a recorded folder', cwd: null as never },
  ])('counts a sibling from $name', async ({ name: _name, ...sibling }) => {
    register('mine', 'devin', { sshConnectionId: sibling.sshConnectionId });
    register('sibling', 'devin', sibling);
    await resumeMine(
      'devin',
      undefined,
      sibling.sshConnectionId ? hostRef('remote', sibling.sshConnectionId) : LOCAL_HOST_REF
    );
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
    expect(resume).not.toHaveBeenCalled();
  });
});
