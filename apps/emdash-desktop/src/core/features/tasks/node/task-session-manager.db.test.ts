/**
 * A task's tmux sessions outlive the app, and after a restart no runtime knows them until the
 * task is opened. Archive and terminate must still end them, by the identity stored on each, and
 * must end nothing of another task: here a second task shares the workspace.
 *
 * The host's `deactivateWorkspace` ends every session under the workspace path, so it is asked
 * for only when no other task on the workspace can still have one: a task that is neither
 * archived nor deleted counts, whether this run has opened it or not. The ACP sessions of the
 * task are not tmux sessions: they end by conversation, also while the workspace stays active.
 */
import { hostRef, LOCAL_HOST_REF, sshConnectionIdOf } from '@emdash/core/primitives/host/api';
import { terminalSessionIdentity } from '@emdash/core/runtimes/terminals/api';
import { runtimeHostUnavailable } from '@emdash/core/services/runtime-broker/api';
import { WireError } from '@emdash/wire/rpc';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskProvider } from '@core/features/projects/api/node/project-provider';
import {
  TaskSessionManager,
  type TaskSessionManagerDependencies,
} from '@core/features/tasks/api/node/task-session-manager';
import { archiveTask } from '@core/features/tasks/node/operations/archiveTask';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { makePtySessionId } from '@core/primitives/pty/api';

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const WORKSPACE_PATH = '/wt/one';
const hosts = [
  ['this computer', LOCAL_HOST_REF],
  ['an SSH host', hostRef('remote', 'conn-1')],
] as const;

describe.each(hosts)('TaskSessionManager ends the tmux sessions of a task on %s', (_name, host) => {
  const workspace = hostFileRefFromNativePath(WORKSPACE_PATH, sshConnectionIdOf(host));
  const terminalKey = (taskId: string, terminalId: string) => ({
    workspace,
    id: makePtySessionId('p', taskId, terminalId),
  });
  /** What `killTmuxSessions` must be asked to end for task `t1`, and nothing more. */
  const taskOneSessions = [
    makePtySessionId('p', 't1', 'acp-1'),
    makePtySessionId('p', 't1', 'term-1'),
    makePtySessionId('p', 't1', 'tui-1'),
    terminalSessionIdentity(terminalKey('t1', 'term-1')),
  ].sort();
  const tmuxKills = (killTmuxSessions: { mock: { calls: unknown[][] } }) =>
    killTmuxSessions.mock.calls.map(([input]) => {
      const { sessionIdentities, workspaceLabel } = input as {
        sessionIdentities: string[];
        workspaceLabel?: string;
      };
      return { sessionIdentities: [...sessionIdentities].sort(), workspaceLabel };
    });
  const onlyTaskOne = [{ sessionIdentities: taskOneSessions, workspaceLabel: 'one' }];

  let fixture: Fixture;
  beforeEach(async () => {
    fixture = await openFixture('empty');
    fixture.sqlite.exec(`
      INSERT INTO workspaces (id, type, kind, location, path) VALUES
        ('root', 'local', 'repository', 'local', '/repo'),
        ('ws', 'local', 'worktree', 'local', '${WORKSPACE_PATH}'),
        ('ws-2', 'local', 'worktree', 'local', '/wt/two');
      INSERT INTO projects (id, name, repository_workspace_id) VALUES ('p', 'P', 'root');
      INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES
        ('t1', 'p', 'one', 'in_progress', 'ws'), ('t2', 'p', 'two', 'in_progress', 'ws');
      INSERT INTO terminals (id, project_id, task_id, name) VALUES
        ('term-1', 'p', 't1', 't'), ('term-2', 'p', 't2', 't');
      INSERT INTO conversations (id, title, project_id, task_id, type) VALUES
        ('tui-1', 'c', 'p', 't1', 'pty'), ('acp-1', 'c', 'p', 't1', 'acp'),
        ('tui-2', 'c', 'p', 't2', 'pty'), ('acp-2', 'c', 'p', 't2', 'acp');
    `);
  });
  afterEach(() => fixture.close());

  function harness() {
    const notFound = { success: false as const, error: { type: 'not-found', message: 'gone' } };
    const done = { success: true as const, data: undefined };
    const kill = vi.fn(async (_input: unknown): Promise<unknown> => notFound);
    const killTmuxSessions = vi.fn(async (_input: unknown): Promise<unknown> => done);
    const stop = vi.fn(async (_input: unknown): Promise<unknown> => done);
    const terminate = vi.fn(async (_input: unknown): Promise<unknown> => done);
    const deactivateWorkspace = vi.fn(async () => done);
    const client = vi.fn(async (_host: unknown): Promise<unknown> => ({
      success: true,
      data: {
        acp: { terminate },
        terminals: { kill, killTmuxSessions },
        tuiAgents: { stop },
        workspaceRegistry: { deactivateWorkspace },
      },
    }));
    const resolveWorkspace = vi.fn(async () => ({
      workspaceId: 'ws',
      projectId: 'p',
      host,
      path: WORKSPACE_PATH,
    }));
    const deactivateParticipants = vi.fn(async () => {});
    // A new manager is the app after a restart: no task is mounted until `mount` opens it.
    const manager = new TaskSessionManager({
      db: fixture.db,
      deactivateWorkspaceParticipants: deactivateParticipants,
      runtimes: { client },
      workspaceIdentity: { resolve: resolveWorkspace },
    } as unknown as TaskSessionManagerDependencies);
    const mount = async (taskId: string, destroyAll = vi.fn(async () => {})) => {
      const taskProvider = {
        taskId,
        conversations: { destroyAll, detachAll: vi.fn(async () => {}) },
      } as unknown as TaskProvider;
      await manager.registerTask(
        taskId,
        { taskProvider, persistData: { workspaceId: 'ws' }, runtimeWorkspace: workspace },
        'p'
      );
      return destroyAll;
    };
    return {
      manager,
      mount,
      client,
      resolveWorkspace,
      kill,
      killTmuxSessions,
      stop,
      terminate,
      deactivateWorkspace,
      deactivateParticipants,
    };
  }

  /** What `killTmuxSessions` must be asked to end for task `t2`, and nothing more. */
  const onlyTaskTwo = [
    {
      sessionIdentities: [
        makePtySessionId('p', 't2', 'acp-2'),
        makePtySessionId('p', 't2', 'term-2'),
        makePtySessionId('p', 't2', 'tui-2'),
        terminalSessionIdentity(terminalKey('t2', 'term-2')),
      ].sort(),
      workspaceLabel: 'one',
    },
  ];
  /** The other task of the workspace is no longer one that can have sessions. */
  const otherTaskGone = [
    ['archived', `UPDATE tasks SET archived_at = CURRENT_TIMESTAMP WHERE id = 't2'`],
    ['marked as deleted', `UPDATE tasks SET deleted_at = CURRENT_TIMESTAMP WHERE id = 't2'`],
    ['deleted', `DELETE FROM tasks WHERE id = 't2'`],
    ['on a workspace of its own', `UPDATE tasks SET workspace_id = 'ws-2' WHERE id = 't2'`],
  ] as const;
  const telemetry = { capture: () => undefined };

  it('ends them when the task was not opened since the app started', async () => {
    const { manager, client, kill, killTmuxSessions, stop, deactivateWorkspace } = harness();
    fixture.sqlite.exec(`UPDATE tasks SET workspace_id = 'ws-2' WHERE id = 't2'`);

    expect(await manager.teardownTask('t1', 'archive', 'ws')).toMatchObject({ success: true });

    expect(client).toHaveBeenCalledWith(host);
    expect(stop.mock.calls).toEqual([[{ conversationId: 'tui-1' }]]);
    expect(kill.mock.calls).toEqual([[{ key: terminalKey('t1', 'term-1') }]]);
    expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskOne);
    expect(deactivateWorkspace).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws' });
  });

  describe.each(['archive', 'terminate'] as const)('%s after a restart', (mode) => {
    it('keeps the workspace active for another task that was not opened either', async () => {
      const { manager, kill, killTmuxSessions, stop, terminate, deactivateWorkspace } = harness();

      expect(await manager.teardownTask('t1', mode, 'ws')).toMatchObject({ success: true });

      expect(terminate.mock.calls).toEqual([[{ conversationId: 'acp-1' }]]);
      expect(stop.mock.calls).toEqual([[{ conversationId: 'tui-1' }]]);
      expect(kill.mock.calls).toEqual([[{ key: terminalKey('t1', 'term-1') }]]);
      expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskOne);
      expect(deactivateWorkspace).not.toHaveBeenCalled();
    });

    it('keeps the workspace active for another task that was not opened, when this one was', async () => {
      const { manager, mount, kill, killTmuxSessions, stop, terminate, deactivateWorkspace } =
        harness();
      const destroyAll = await mount('t1');

      expect(await manager.teardownTask('t1', mode)).toMatchObject({ success: true });

      // The provider stops the TUI agents of the task; nothing but the manager ends its ACP ones.
      expect(destroyAll).toHaveBeenCalledOnce();
      expect(stop).not.toHaveBeenCalled();
      expect(terminate.mock.calls).toEqual([[{ conversationId: 'acp-1' }]]);
      expect(kill.mock.calls).toEqual([[{ key: terminalKey('t1', 'term-1') }]]);
      expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskOne);
      expect(deactivateWorkspace).not.toHaveBeenCalled();
    });

    it('releases what this computer holds for the workspace when no task is open on it', async () => {
      const { manager, mount, deactivateParticipants, deactivateWorkspace } = harness();
      await mount('t1');

      await manager.teardownTask('t1', mode);

      // File search and previews serve the opened tasks only; the task not opened uses neither.
      expect(deactivateParticipants).toHaveBeenCalledOnce();
      expect(deactivateWorkspace).not.toHaveBeenCalled();
    });

    describe.each(otherTaskGone)('when the other task is %s', (_state, sql) => {
      it.each(['opened', 'not opened'] as const)(
        'deactivates the workspace on the host for the last task, %s',
        async (opened) => {
          const { manager, mount, killTmuxSessions, deactivateWorkspace } = harness();
          fixture.sqlite.exec(sql);
          if (opened === 'opened') await mount('t1');

          expect(await manager.teardownTask('t1', mode, 'ws')).toMatchObject({ success: true });

          expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskOne);
          expect(deactivateWorkspace).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws' });
        }
      );
    });
  });

  it('deactivates the workspace on the host once, when its last task is archived', async () => {
    const { manager, mount, killTmuxSessions, terminate, deactivateWorkspace } = harness();
    await mount('t1');

    await archiveTask(fixture.db, manager, 'p', 't1', telemetry);
    expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskOne);
    expect(terminate.mock.calls).toEqual([[{ conversationId: 'acp-1' }]]);
    expect(deactivateWorkspace).not.toHaveBeenCalled();

    killTmuxSessions.mockClear();
    terminate.mockClear();
    await archiveTask(fixture.db, manager, 'p', 't2', telemetry);
    expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskTwo);
    expect(terminate.mock.calls).toEqual([[{ conversationId: 'acp-2' }]]);
    expect(deactivateWorkspace).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws' });
  });

  it('keeps the workspace active for a task that was detached and not opened again', async () => {
    const { manager, mount, killTmuxSessions, deactivateWorkspace } = harness();
    await mount('t1');
    await mount('t2');
    // A project is closed with tmux enabled, opened again, and only one of its tasks is opened.
    await manager.teardownAllForProject('p', 'detach');
    await mount('t1');

    expect(await manager.teardownTask('t1', 'archive')).toMatchObject({ success: true });

    expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskOne);
    expect(deactivateWorkspace).not.toHaveBeenCalled();
  });

  it('deactivates the workspace on the host when the last of its opened tasks is terminated', async () => {
    const { manager, mount, deactivateWorkspace } = harness();
    await mount('t1');
    await mount('t2');

    // A project is closed with tmux disabled: both tasks stay in the database, with no session.
    await manager.teardownAllForProject('p', 'terminate');

    expect(deactivateWorkspace).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws' });
  });

  it('keeps the workspace active for a terminated task that was opened again', async () => {
    const { manager, mount, deactivateWorkspace } = harness();
    await mount('t1');
    await mount('t2');
    await manager.teardownTask('t1', 'terminate');
    expect(deactivateWorkspace).not.toHaveBeenCalled();
    await mount('t1');
    await manager.teardownTask('t1', 'detach');

    // `t1` was opened again and only detached: its sessions are running.
    await manager.teardownTask('t2', 'terminate');
    expect(deactivateWorkspace).not.toHaveBeenCalled();
  });

  it('keeps the sessions of every task on detach, also of one that was not opened', async () => {
    const { manager, mount, client, kill, killTmuxSessions, stop, terminate, deactivateWorkspace } =
      harness();
    await mount('t1');

    expect(await manager.teardownTask('t1', 'detach')).toMatchObject({ success: true });
    expect(await manager.teardownTask('t2', 'detach', 'ws')).toMatchObject({ success: true });

    expect(client).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(killTmuxSessions).not.toHaveBeenCalled();
    expect(deactivateWorkspace).not.toHaveBeenCalled();
  });

  it('ends them, and nothing of the other task, when the workspace stays in use', async () => {
    const { manager, mount, kill, killTmuxSessions, stop, terminate, deactivateWorkspace } =
      harness();
    const destroyOther = await mount('t2');

    expect(await manager.teardownTask('t1', 'archive', 'ws')).toMatchObject({ success: true });

    expect(terminate.mock.calls).toEqual([[{ conversationId: 'acp-1' }]]);
    expect(stop.mock.calls).toEqual([[{ conversationId: 'tui-1' }]]);
    expect(kill.mock.calls).toEqual([[{ key: terminalKey('t1', 'term-1') }]]);
    expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskOne);
    expect(deactivateWorkspace).not.toHaveBeenCalled();
    expect(destroyOther).not.toHaveBeenCalled();
  });

  it('ends the session of a terminal that was not opened in a task that is', async () => {
    const { manager, mount, kill, killTmuxSessions, stop } = harness();
    const destroyAll = await mount('t1');

    expect(await manager.teardownTask('t1', 'archive')).toMatchObject({ success: true });

    // The task's provider stops its agents; the manager does not ask a second time.
    expect(destroyAll).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    expect(kill.mock.calls).toEqual([[{ key: terminalKey('t1', 'term-1') }]]);
    expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskOne);
  });

  it('ends them by identity when the teardown fails', async () => {
    const { manager, mount, killTmuxSessions } = harness();
    await mount(
      't1',
      vi.fn(async () => {
        throw new Error('agent runtime is gone');
      })
    );

    expect(await manager.teardownTask('t1', 'terminate')).toMatchObject({
      success: false,
      error: { message: 'agent runtime is gone' },
    });

    expect(tmuxKills(killTmuxSessions)).toEqual(onlyTaskOne);
  });

  it('keeps every session on detach, also when the detach fails', async () => {
    const { manager, mount, client, resolveWorkspace, kill, killTmuxSessions, stop } = harness();
    await mount('t1');
    await mount('t2');

    expect(await manager.teardownTask('t1', 'detach')).toMatchObject({ success: true });
    resolveWorkspace.mockRejectedValueOnce(new Error('workspace lookup failed'));
    expect(await manager.teardownTask('t2', 'detach')).toMatchObject({ success: false });
    await manager.teardownTask('t1', 'detach', 'ws');

    expect(client).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(killTmuxSessions).not.toHaveBeenCalled();
  });

  it('archives a task whose host cannot be reached', async () => {
    const { manager, client, killTmuxSessions } = harness();
    client.mockResolvedValue({ success: false, error: runtimeHostUnavailable(host, 'offline') });

    expect(await manager.teardownTask('t1', 'archive', 'ws')).toMatchObject({ success: true });

    expect(killTmuxSessions).not.toHaveBeenCalled();
  });

  it('archives a task whose runtime stops answering, without asking it again', async () => {
    const { manager, kill, killTmuxSessions } = harness();
    fixture.sqlite.exec(
      `INSERT INTO terminals (id, project_id, task_id, name) VALUES ('term-1b', 'p', 't1', 't')`
    );
    kill.mockRejectedValue(new WireError('TIMEOUT', 'no answer'));

    expect(await manager.teardownTask('t1', 'archive', 'ws')).toMatchObject({ success: true });

    expect(kill).toHaveBeenCalledOnce();
    expect(killTmuxSessions).not.toHaveBeenCalled();
  });

  it('ends the other sessions of a task whose ACP runtime stops answering', async () => {
    const { manager, kill, killTmuxSessions, stop, terminate } = harness();
    fixture.sqlite.exec(
      `INSERT INTO conversations (id, title, project_id, task_id, type)
         VALUES ('acp-1b', 'c', 'p', 't1', 'acp')`
    );
    terminate.mockRejectedValue(new WireError('TIMEOUT', 'no answer'));

    expect(await manager.teardownTask('t1', 'archive', 'ws')).toMatchObject({ success: true });

    expect(terminate).toHaveBeenCalledOnce();
    expect(stop.mock.calls).toEqual([[{ conversationId: 'tui-1' }]]);
    expect(kill.mock.calls).toEqual([[{ key: terminalKey('t1', 'term-1') }]]);
    expect(killTmuxSessions).toHaveBeenCalledOnce();
  });
});
