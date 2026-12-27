/**
 * Property: provisioning a task's workspace reports the same workspace identity on every
 * call — the first (which activates the workspace) and every repeat that hits the
 * already-provisioned fast path — and that identity carries the host's SSH connection id
 * (none for a local host). Archive teardown in between does not change it either.
 *
 * Model-based (`fc.commands`) over the real `TaskService` and `TaskSessionManager`
 * with faked registry rows, runtime access and task assembly. Commands provision the
 * task (possibly several overlapping calls) or tear it down ('archive' / 'detach'). The
 * model tracks whether the task is live: after every command the session manager holds
 * the task (in workspace-1) exactly when the model says it is live.
 *
 * Guards:
 *  - 22e996945e (#1980) provisioning a task that was already live returned
 *    `sshConnectionId: undefined`, so an existing SSH task lost its connection metadata
 *    and its sessions resolved against the local host.
 */
import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import { ok } from '@emdash/shared';
import { createManualClock } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { TaskService } from './task-service';
import { TaskSessionManager } from './task-session-manager';

const operationMocks = vi.hoisted(() => ({
  buildTaskFromWorkspace: vi.fn(),
  createWorkspaceRegistry: vi.fn(),
  tryAcquireWorkspaceRuntime: vi.fn(),
}));

vi.mock('@core/features/tasks/api/node/task-provider-assembly', () => ({
  buildTaskFromWorkspace: operationMocks.buildTaskFromWorkspace,
}));

vi.mock('@core/features/workspaces/api/node/registry', () => ({
  createWorkspaceRegistry: operationMocks.createWorkspaceRegistry,
}));

vi.mock('@core/features/workspaces/api/node/runtime-access', () => ({
  tryAcquireWorkspaceRuntime: operationMocks.tryAcquireWorkspaceRuntime,
}));

type Real = { service: TaskService; sessions: TaskSessionManager };
type Model = { host: HostRef; live: boolean };

function expectLiveMatches(model: Model, real: Real) {
  expect(real.sessions.getTask('task-1') !== undefined).toBe(model.live);
  expect(real.sessions.getWorkspaceId('task-1')).toBe(model.live ? 'workspace-1' : undefined);
}

function makeReal(host: HostRef): Real {
  const identity = {
    workspaceId: 'workspace-1',
    projectId: 'project-1',
    host,
    path: '/repo/task',
  };
  const row = {
    id: 'task-1',
    projectId: 'project-1',
    workspaceId: identity.workspaceId,
    name: 'Task',
    status: 'todo',
    linkedIssue: null,
    archivedAt: null,
    lastInteractedAt: null,
    createdAt: '2026-09-16T00:00:00.000Z',
    updatedAt: '2026-09-16T00:00:00.000Z',
    statusChangedAt: '2026-09-16T00:00:00.000Z',
    isPinned: 0,
    type: 'task',
    automationRunId: null,
  };
  const db = {
    // The session manager awaits its queries without a limit: the task has no conversation or
    // terminal, and no other task shares its workspace.
    select: () => ({
      from: () => ({
        where: () => Object.assign(Promise.resolve([]), { limit: async () => [row] }),
      }),
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  };
  const client = {
    workspaceRegistry: {
      activateWorkspace: async () => ok({}),
      deactivateWorkspace: async () => ok(),
    },
    tuiAgents: {},
  };
  const runtimes = { client: async () => ok(client) };
  const workspaceIdentity = { resolve: async () => identity };
  const sessions = new TaskSessionManager({
    clock: createManualClock(),
    db,
    runtimes,
    workspaceIdentity,
    deactivateWorkspaceParticipants: async () => {},
  } as never);
  const taskProvider = {
    taskId: row.id,
    conversations: { destroyAll: async () => {}, detachAll: async () => {} },
  };
  operationMocks.createWorkspaceRegistry.mockReturnValue({
    getLive: () => ({
      id: identity.workspaceId,
      path: identity.path,
      kind: 'worktree',
      config: null,
      observedStatus: 'present',
    }),
  });
  operationMocks.tryAcquireWorkspaceRuntime.mockResolvedValue(ok({ identity, client, files: {} }));
  operationMocks.buildTaskFromWorkspace.mockResolvedValue(ok({ taskProvider }));
  const service = new TaskService({
    db,
    sessions,
    runtimes,
    workspaceIdentity,
    projects: { requireAttached: () => ok({ projectId: row.projectId }) },
    creations: { pending: () => undefined },
    lifecycleParticipants: [],
    sessionLaunchContexts: {},
    createConversationProvider: vi.fn(),
  } as never);
  return { service, sessions };
}

function expectedIdentity(host: HostRef) {
  return {
    workspaceId: 'workspace-1',
    sshConnectionId: host.type === 'remote' ? host.id : undefined,
  };
}

class Provision implements fc.AsyncCommand<Model, Real> {
  constructor(readonly overlapping: number) {}
  check() {
    return true;
  }
  async run(model: Model, real: Real) {
    const results = await Promise.all(
      Array.from({ length: this.overlapping }, () => real.service.provisionWorkspace('task-1'))
    );
    for (const result of results) {
      expect(result.success).toBe(true);
      if (!result.success) continue;
      expect({
        workspaceId: result.data.workspaceId,
        sshConnectionId: result.data.sshConnectionId,
      }).toEqual(expectedIdentity(model.host));
    }
    model.live = true;
    expectLiveMatches(model, real);
  }
  toString() {
    return `provision(x${this.overlapping})`;
  }
}

class Teardown implements fc.AsyncCommand<Model, Real> {
  constructor(readonly mode: 'archive' | 'detach') {}
  check() {
    return true;
  }
  async run(model: Model, real: Real) {
    const result = await real.sessions.teardownTask('task-1', this.mode, 'workspace-1');
    expect(result.success).toBe(true);
    model.live = false;
    expectLiveMatches(model, real);
  }
  toString() {
    return `teardown(${this.mode})`;
  }
}

const commands = fc.commands(
  [
    fc.integer({ min: 1, max: 3 }).map((n) => new Provision(n)),
    fc.constantFrom('archive' as const, 'detach' as const).map((mode) => new Teardown(mode)),
  ],
  { maxCommands: 8 }
);

describe('TaskService.provisionWorkspace identity (property)', () => {
  it('reports the host SSH connection on every provision, first or repeated', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('local' as const, 'remote' as const),
        commands,
        async (kind, cmds) => {
          // A fresh host ref per run, so nothing the code does to it carries over.
          const host = kind === 'remote' ? hostRef('remote', 'ssh-1') : { ...LOCAL_HOST_REF };
          await fc.asyncModelRun(
            () => ({ model: { host, live: false }, real: makeReal(host) }),
            cmds
          );
        }
      )
    );
  });
});
