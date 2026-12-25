/**
 * PR #3607 (Greptile, round 3): the ownership guard must only decide which workspaces are
 * removed, not which sessions are stopped. Project A is deleted while project B (the same
 * folder added again) claims A's repository row and reuses A's worktree. A's sessions in
 * those workspaces (terminal, TUI agent, ACP agent; in the worktree and in the repository
 * root) must end; B's sessions and B's workspaces must not be touched.
 * Uses the real desktop session-cleanup functions with recording runtime clients.
 */
import { hostRef, type HostRef } from '@emdash/core/primitives/host/api';
import type { Logger } from '@emdash/shared/logger';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteProject,
  type ProjectDeletionDependencies,
} from '@core/features/projects/node/operations/deleteProject';
import { killTaskSessions } from '@core/features/tasks/api/node/task-session-cleanup';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';
import {
  killLifecycleAcpSessions,
  killLifecycleTerminalSessions,
  resolveLifecycleSessionTargets,
  type SessionCleanupDependencies,
} from '@main/core/runtime/operations/session-cleanup';

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const provenanceConfig = JSON.stringify({
  version: '2',
  git: {
    kind: 'create-branch',
    branchName: 'feature/example',
    fromBranch: { type: 'local', branch: 'main' },
    pushBranch: false,
  },
  workspace: { kind: 'new-worktree' },
});

describe('deleteProject ends the deleted project’s sessions in workspaces it keeps', () => {
  let fixture: Fixture;
  beforeEach(async () => {
    fixture = await openFixture('empty');
  });
  afterEach(() => fixture.close());

  it('kills A’s terminal, TUI and ACP sessions in a reused worktree and the claimed root, and nothing of B', async () => {
    fixture.sqlite.exec(`
      INSERT INTO workspaces (id, type, kind, location, path) VALUES ('root', 'local', 'repository', 'local', '/repo');
      INSERT INTO workspaces (id, type, kind, location, path, parent_id, config) VALUES
        ('wt-1', 'local', 'worktree', 'local', '/wt/one', 'root', '${provenanceConfig}');
      INSERT INTO projects (id, name, repository_workspace_id) VALUES ('a', 'A', 'root');
      INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES
        ('ta-wt', 'a', 'in worktree', 'in_progress', 'wt-1'),
        ('ta-root', 'a', 'in root', 'in_progress', 'root');
      INSERT INTO terminals (id, project_id, task_id, name) VALUES
        ('term-a-wt', 'a', 'ta-wt', 't'), ('term-a-root', 'a', 'ta-root', 't');
      INSERT INTO conversations (id, title, project_id, task_id, type) VALUES
        ('acp-a', 'c', 'a', 'ta-wt', 'acp'), ('tui-a', 'c', 'a', 'ta-wt', 'pty');
    `);
    // B is added right after A is hidden (the first awaited step of the delete), claims
    // A's repository row and reuses wt-1, with sessions of its own.
    const readd = () => {
      fixture.sqlite.exec(`
        INSERT INTO projects (id, name, repository_workspace_id) VALUES ('b', 'B', 'root');
        INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES ('tb', 'b', 'b', 'in_progress', 'wt-1');
        INSERT INTO terminals (id, project_id, task_id, name) VALUES ('term-b', 'b', 'tb', 't');
        INSERT INTO conversations (id, title, project_id, task_id, type) VALUES
          ('acp-b', 'c', 'b', 'tb', 'acp'), ('tui-b', 'c', 'b', 'tb', 'pty');
      `);
    };

    const killed: string[] = [];
    const deleteWorktree = vi.fn(async () => ok);
    const dependencies = deletionDependencies({
      runtimesFor: () => recordingRuntimes(killed),
      invalidate: async () => readd(),
      deleteWorktree,
    });

    expect((await deleteProject(dependencies, 'a')).success).toBe(true);

    // A's sessions end, wherever they run.
    expect(killed).toEqual(expect.arrayContaining(['acp:acp-a', 'tui:tui-a']));
    const terminalKill = (path: string, id: string) =>
      killed.some(
        (entry) =>
          entry.startsWith('terminal:') &&
          entry.includes(JSON.stringify(path.split('/').filter(Boolean))) &&
          entry.endsWith(id)
      );
    expect(terminalKill('/wt/one', 'a:ta-wt:term-a-wt')).toBe(true);
    expect(terminalKill('/repo', 'a:ta-root:term-a-root')).toBe(true);
    expect(
      killed.some((entry) => entry.startsWith('tmux:one:') && entry.includes('term-a-wt'))
    ).toBe(true);
    // B's sessions and workspaces are untouched.
    expect(killed.filter((entry) => /(^|:)(b|tb|acp-b|tui-b|term-b)(:|$)/.test(entry))).toEqual([]);
    expect(deleteWorktree).not.toHaveBeenCalled();
    expect(
      fixture.sqlite
        .prepare(
          `SELECT id FROM workspaces WHERE untracked_at IS NULL AND deletion_tombstone IS NULL ORDER BY id`
        )
        .all()
    ).toEqual([{ id: 'root' }, { id: 'wt-1' }]);
  });

  it('lets deletion continue when an SSH host is offline', async () => {
    const sessions: SessionCleanupDependencies = {
      getAcpRuntimeClient: async () => {
        throw new Error('SSH host is offline');
      },
      getTuiAgentsRuntimeClient: async () => {
        throw new Error('should not resolve another remote client');
      },
      getTerminalsRuntimeClient: async () => {
        throw new Error('should not resolve another remote client');
      },
    };
    const targets = {
      acpConversationIds: ['conversation-1'],
      tuiConversationIds: [],
      terminalSessionIds: [],
      tmuxSessionIdentities: [],
    };

    await expect(
      killTaskSessions(
        {
          db: fixture.db,
          sessionCleanup: {
            resolve: async () => targets,
            killAcp: (db, scope, nextTargets) =>
              killLifecycleAcpSessions(sessions, db, scope, nextTargets),
            killTerminals: async () => {
              throw new Error('should not run after the host lookup fails');
            },
          },
        },
        { id: 'task-1', projectId: 'project-1' },
        hostRef('remote', 'conn1'),
        '/workspace/task'
      )
    ).resolves.toBeUndefined();
  });

  it('kills tmux sessions of unopened tasks on the project host once the attachment is gone', async () => {
    seedUnopenedSshTask();
    const local: string[] = [];
    const remote: string[] = [];
    const invalidate = vi.fn(async () => {});

    const result = await deleteProject(
      deletionDependencies({
        runtimesFor: (host) => recordingRuntimes(host.type === 'remote' ? remote : local),
        invalidate,
        deleteWorktree: vi.fn(async () => ok),
      }),
      'a'
    );

    expect(result.success).toBe(true);
    expect(invalidate).toHaveBeenCalledWith('a', 'deletion');
    expect(remote).toContain('tmux:repo:a:ta:term-a');
    expect(local).toEqual([]);
  });

  it('keeps the host connected until the sessions have ended', async () => {
    seedUnopenedSshTask();
    const killed: string[] = [];
    // The project attachment holds the only lease; without one the runtime is detached.
    let leases = 1;

    const result = await deleteProject(
      deletionDependencies({
        runtimesFor: () => {
          if (leases === 0) throw new Error('Runtime demand released');
          return recordingRuntimes(killed);
        },
        hosts: {
          requireReady: (host) => ({ success: true, data: { host, generation: 1 } }),
          lease: (_host, owner) => {
            leases += 1;
            owner.add(() => {
              leases -= 1;
            });
          },
        },
        invalidate: async () => {
          leases -= 1;
        },
        deleteWorktree: vi.fn(async () => ok),
      }),
      'a'
    );

    expect(result.success).toBe(true);
    expect(killed).toContain('tmux:repo:a:ta:term-a');
    expect(leases).toBe(0);
  });

  it('does not start connecting to an offline host', async () => {
    seedUnopenedSshTask();
    const lease = vi.fn();

    const result = await deleteProject(
      deletionDependencies({
        runtimesFor: () => {
          throw new Error('offline');
        },
        hosts: { requireReady: () => ({ success: false }) as never, lease },
        invalidate: async () => {},
        deleteWorktree: vi.fn(async () => ok),
      }),
      'a'
    );

    expect(result.success).toBe(true);
    expect(lease).not.toHaveBeenCalled();
  });

  function seedUnopenedSshTask(): void {
    fixture.sqlite.exec(`
      INSERT INTO ssh_connections (id, name, host, username) VALUES ('ssh-1', 'box', 'example.test', 'dev');
      INSERT INTO workspaces (id, type, kind, location, ssh_connection_id, path) VALUES
        ('root', 'project-ssh', 'repository', 'remote', 'ssh-1', '/repo');
      INSERT INTO projects (id, name, repository_workspace_id) VALUES ('a', 'A', 'root');
      INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES
        ('ta', 'a', 'unopened', 'in_progress', 'root');
      INSERT INTO terminals (id, project_id, task_id, name) VALUES ('term-a', 'a', 'ta', 't');
    `);
  }

  function deletionDependencies(options: {
    hosts?: ProjectDeletionDependencies['hosts'];
    runtimesFor: (host: HostRef) => ReturnType<typeof recordingRuntimes>;
    invalidate: ProjectDeletionDependencies['projects']['invalidate'];
    deleteWorktree: () => Promise<typeof ok>;
  }): ProjectDeletionDependencies {
    const sessions: SessionCleanupDependencies = {
      getAcpRuntimeClient: async (host) => options.runtimesFor(host).acp as never,
      getTuiAgentsRuntimeClient: async (host) => options.runtimesFor(host).tuiAgents as never,
      getTerminalsRuntimeClient: async (host) => options.runtimesFor(host).terminals as never,
    };
    return {
      db: fixture.db,
      runtimes: {
        client: async () => ({
          success: true as const,
          data: {
            workspaceRegistry: {
              deleteWorktree: options.deleteWorktree,
              deleteWorkspace: async () => ok,
            },
          },
        }),
      } as never,
      automations: { removeProjectDeployments: async () => {} },
      getMementosRuntimeClient: async () =>
        ({
          deleteBySubject: async () => ok,
          deleteOrphans: async () => ok,
        }) as unknown as MementosRuntimeClient,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger,
      hosts: options.hosts ?? {
        lease: () => {},
        requireReady: () => ({ success: false }) as never,
      },
      projects: { invalidate: options.invalidate },
      pullRequests: { deleteProjectData: async () => {} },
      sessionCleanup: {
        resolve: (db, scope, context) =>
          resolveLifecycleSessionTargets(sessions, db, scope, context),
        killAcp: (db, scope, targets) => killLifecycleAcpSessions(sessions, db, scope, targets),
        killTerminals: (db, scope, context, targets) =>
          killLifecycleTerminalSessions(sessions, db, scope, context, targets),
      },
      telemetry: { capture: vi.fn() },
    };
  }
});

const ok = { success: true as const, data: undefined };

/** Session runtimes of one host that write down what they were asked to kill. */
function recordingRuntimes(killed: string[]) {
  return {
    acp: {
      terminate: async ({ conversationId }: { conversationId: string }) => {
        killed.push(`acp:${conversationId}`);
        return ok;
      },
    },
    tuiAgents: {
      delete: async ({ conversationId }: { conversationId: string }) => {
        killed.push(`tui:${conversationId}`);
        return ok;
      },
    },
    terminals: {
      kill: async ({ key }: { key: { workspace: unknown; id: string } }) => {
        killed.push(`terminal:${JSON.stringify(key.workspace)}:${key.id}`);
        return ok;
      },
      killTmuxSessions: async (input: { sessionIdentities: string[]; workspaceLabel?: string }) => {
        for (const id of input.sessionIdentities) killed.push(`tmux:${input.workspaceLabel}:${id}`);
        return ok;
      },
    },
  };
}
