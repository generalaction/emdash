/**
 * Law: for every task shape (owned / scanner-adopted worktree, directory, no workspace;
 * repository and task workspace each local or on one of two SSH hosts, the same host or
 * not; shared or not), every delete option and every outcome of the session cleanup and
 * host verb (succeeds, fails, throws, slow), deletion and archive keep the documented
 * order and never let a teardown failure block the task's removal:
 *  - delete kills the sessions the resolver reports, on the task's scope and host (the
 *    workspace's host, or the repository's when the task has no workspace), while
 *    the task row still exists and before the host removes anything;
 *  - a failing or throwing session cleanup never blocks delete; a failing, throwing or
 *    slow teardown never blocks archive, and archive resolves only after teardown settled;
 *  - delete resolves only after the host removal it started has completed;
 *  - delete always removes the task row; it reports success unless the host removal it
 *    asked for did not succeed, in which case it reports that the worktree was not removed;
 *  - the host removal is asked of the workspace's own host runtime (not the repository's
 *    when they differ), only for an owned, unshared worktree the caller did not decline,
 *    with the caller's deleteBranch;
 *  - archive only reaps sessions ('archive' teardown), it never removes the workspace: the
 *    task row stays (archived) and the workspace row stays tracked.
 *
 * Guards:
 *  - 0087065375, session half: delete tears sessions down (resolve + kill) while the row
 *    exists and waits for it; its detached-tmux fallback and teardown-script wait are not
 *    tested (session cleanup is faked here).
 *  - 7157556a93, throwing half: a throwing teardown never aborts delete or archive; an
 *    unsuccessful-but-not-throwing archive teardown has no counterpart today and is not tested.
 *  - afcae6638b, 659d84f172: archive returned before its teardown finished.
 *  - 7e0cbd42be, task-delete half: the workspace removal goes to the workspace's own host;
 *    the archive cleanup half no longer exists and the project-delete cascade is not tested.
 */
import { LOCAL_HOST_REF, formatHostRef, type HostRef } from '@emdash/core/primitives/host/api';
import { deferred } from '@emdash/shared/testing';
import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import { tasks } from '@core/services/app-db/node/schema';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { archiveTask } from './archiveTask';
import { deleteTask, WORKTREE_NOT_REMOVED, type TaskDeletionDependencies } from './deleteTask';

// A macrotask runs only once the microtask queue is empty, so waiting for one drains every
// pending microtask, however long the chain (captured before any fake timers are installed).
const realSetImmediate = globalThis.setImmediate;
const drainMicrotasks = () => new Promise<void>((resolve) => realSetImmediate(() => resolve()));

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

type HostName = 'local' | 'ssh-1' | 'ssh-2';

type Scenario = {
  workspace: 'owned-worktree' | 'adopted-worktree' | 'directory' | 'none';
  repositoryHost: HostName;
  workspaceHost: HostName;
  shared: boolean;
  deleteWorktree: boolean | undefined;
  deleteBranch: boolean | undefined;
  hasSessions: boolean;
  cleanup: 'ok' | 'resolve-throws' | 'kill-throws';
  verb: 'ok' | 'fails' | 'unreachable' | 'client-unavailable';
};

const hostNameArb = fc.constantFrom<HostName>('local', 'ssh-1', 'ssh-2');

function hostColumns(name: HostName) {
  return name === 'local'
    ? ({ type: 'local', location: 'local', sshConnectionId: null } as const)
    : ({ type: 'project-ssh', location: 'remote', sshConnectionId: name } as const);
}

function hostRefOf(name: HostName): HostRef {
  return name === 'local' ? (LOCAL_HOST_REF as HostRef) : { type: 'remote', id: name };
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  // Owned worktrees are the only shape that reaches the host; weight them up.
  workspace: fc.oneof(
    { arbitrary: fc.constant('owned-worktree' as const), weight: 3 },
    { arbitrary: fc.constant('adopted-worktree' as const), weight: 1 },
    { arbitrary: fc.constant('directory' as const), weight: 1 },
    { arbitrary: fc.constant('none' as const), weight: 1 }
  ),
  // Drawn separately: the repository and the task workspace often live on different hosts.
  repositoryHost: hostNameArb,
  workspaceHost: hostNameArb,
  shared: fc.boolean(),
  deleteWorktree: fc.constantFrom(true, false, undefined),
  deleteBranch: fc.constantFrom(true, false, undefined),
  hasSessions: fc.boolean(),
  cleanup: fc.constantFrom('ok' as const, 'resolve-throws' as const, 'kill-throws' as const),
  verb: fc.constantFrom(
    'ok' as const,
    'fails' as const,
    'unreachable' as const,
    'client-unavailable' as const
  ),
});

async function flush(): Promise<void> {
  await drainMicrotasks();
}

describe('task teardown order (property)', () => {
  let fixture: Fixture;
  let seq = 0;

  beforeAll(async () => {
    fixture = await openFixture('empty');
    fixture.sqlite
      .prepare(
        `INSERT INTO ssh_connections (id, name, host, username) VALUES
           ('ssh-1', 'remote', 'example.test', 'me'),
           ('ssh-2', 'other', 'other.test', 'me')`
      )
      .run();
  });

  afterAll(() => {
    fixture.close();
  });

  function taskRowExists(taskId: string): boolean {
    return fixture.sqlite.prepare('SELECT id FROM tasks WHERE id = ?').get(taskId) !== undefined;
  }

  async function seed(s: Scenario) {
    seq += 1;
    const n = seq;
    const ids = {
      project: `project-${n}`,
      repo: `repo-${n}`,
      workspace: `workspace-${n}`,
      task: `task-${n}`,
      sibling: `sibling-${n}`,
    };
    await fixture.db.insert(workspaces).values({
      id: ids.repo,
      ...hostColumns(s.repositoryHost),
      kind: 'repository',
      path: `/repo-${n}`,
    });
    fixture.sqlite
      .prepare(`INSERT INTO projects (id, name, repository_workspace_id) VALUES (?, 'P', ?)`)
      .run(ids.project, ids.repo);
    if (s.workspace !== 'none') {
      await fixture.db.insert(workspaces).values({
        id: ids.workspace,
        ...hostColumns(s.workspaceHost),
        kind: s.workspace === 'directory' ? 'directory' : 'worktree',
        path: `/repo-${n}/.worktrees/task`,
        parentId: ids.repo,
        config:
          s.workspace === 'owned-worktree'
            ? {
                version: '2',
                git: {
                  kind: 'create-branch',
                  branchName: `branch-${n}`,
                  fromBranch: { type: 'local', branch: 'main' },
                },
                workspace: { kind: 'new-worktree' },
              }
            : null,
      });
    }
    const workspaceId = s.workspace === 'none' ? null : ids.workspace;
    await fixture.db.insert(tasks).values({
      id: ids.task,
      projectId: ids.project,
      name: 'Task',
      status: 'in_progress',
      workspaceId,
    });
    if (s.shared && workspaceId) {
      await fixture.db.insert(tasks).values({
        id: ids.sibling,
        projectId: ids.project,
        name: 'Sibling',
        status: 'in_progress',
        workspaceId,
      });
    }
    // Sessions and the host removal follow the task workspace; a task without one falls
    // back to the repository's host.
    const expectedHost = hostRefOf(s.workspace === 'none' ? s.repositoryHost : s.workspaceHost);
    return { ids, workspaceId, expectedHost };
  }

  it(
    'delete kills sessions first, never blocks on cleanup, and awaits the host removal on the workspace host',
    async () => {
      await fc.assert(
        fc.asyncProperty(scenarioArb, async (s) => {
          const { ids, expectedHost } = await seed(s);
          const events: string[] = [];
          const verbGate = deferred();
          const clientHosts: string[] = [];
          const verbCalls: Array<{ workspaceId: string; deleteBranch: boolean }> = [];
          const kills: string[] = [];
          const sessionTargets = {
            acpConversationIds: s.hasSessions ? ['acp-1'] : [],
            tuiConversationIds: [] as string[],
            terminalSessionIds: s.hasSessions ? ['term-1'] : [],
            tmuxSessionIdentities: [] as string[],
          };
          const dependencies: TaskDeletionDependencies = {
            db: fixture.db,
            runtimes: {
              client: async (host: HostRef) => {
                clientHosts.push(formatHostRef(host));
                if (s.verb === 'client-unavailable') {
                  return {
                    success: false as const,
                    error: { type: 'host-unreachable', message: 'down' },
                  };
                }
                return {
                  success: true as const,
                  data: {
                    workspaceRegistry: {
                      deleteWorktree: async (input: {
                        workspaceId: string;
                        deleteBranch: boolean;
                      }) => {
                        verbCalls.push(input);
                        events.push('verb-start');
                        await verbGate.promise;
                        events.push('verb-end');
                        if (s.verb === 'fails') {
                          return {
                            success: false as const,
                            error: { type: 'git-failed', message: 'nope' },
                          };
                        }
                        if (s.verb === 'unreachable') {
                          return {
                            success: false as const,
                            error: { type: 'host-unreachable', message: 'gone' },
                          };
                        }
                        return { success: true as const, data: undefined };
                      },
                      deleteWorkspace: async () => {
                        events.push('delete-workspace');
                        return { success: true as const, data: undefined };
                      },
                    },
                  },
                };
              },
            },
            sessionCleanup: {
              resolve: async () => {
                events.push(taskRowExists(ids.task) ? 'resolve:row-live' : 'resolve:row-gone');
                if (s.cleanup === 'resolve-throws') throw new Error('runtime gone');
                return sessionTargets;
              },
              killAcp: async (_db, scope, targets) => {
                kills.push(`acp:${scope.taskId}:${scope.hostRef}:${targets.acpConversationIds}`);
                events.push(taskRowExists(ids.task) ? 'kill:row-live' : 'kill:row-gone');
                if (s.cleanup === 'kill-throws') throw new Error('kill failed');
              },
              killTerminals: async (_db, scope, _context, targets) => {
                kills.push(
                  `terminals:${scope.taskId}:${scope.hostRef}:${targets.terminalSessionIds}`
                );
                events.push(taskRowExists(ids.task) ? 'kill:row-live' : 'kill:row-gone');
                if (s.cleanup === 'kill-throws') throw new Error('kill failed');
              },
            },
            getMementosRuntimeClient: async () =>
              ({
                deleteBySubject: async () => ({ success: true as const, data: undefined }),
              }) as unknown as MementosRuntimeClient,
            telemetry: { capture: () => undefined },
            evictFileSearchRoot: () => undefined,
            forgetEditorBuffers: () => undefined,
          };

          let settled = false;
          const pending = deleteTask(dependencies, {
            taskId: ids.task,
            deleteWorktree: s.deleteWorktree,
            deleteBranch: s.deleteBranch,
          }).finally(() => {
            settled = true;
          });
          let result: Awaited<typeof pending>;
          try {
            await flush();
            if (events.includes('verb-start')) {
              // The host removal is still running: delete must still be waiting for it.
              expect(settled, 'delete resolved before the host removal finished').toBe(false);
            }
          } finally {
            verbGate.resolve();
            result = await pending;
          }

          // Never blocked by cleanup or the host: the task row is gone either way.
          expect(taskRowExists(ids.task)).toBe(false);
          // The result reports a worktree left behind, and nothing else.
          const removes =
            s.workspace === 'owned-worktree' && !s.shared && s.deleteWorktree !== false;
          if (removes && s.verb !== 'ok') {
            expect(result).toMatchObject({ success: false, error: { type: WORKTREE_NOT_REMOVED } });
          } else {
            expect(result).toEqual({ success: true, data: { worktreeRemoved: removes } });
          }

          // Sessions are torn down first, while the task row is still live.
          expect(events[0]).toBe('resolve:row-live');
          for (const event of events) expect(event).not.toMatch(/row-gone/);
          const firstVerb = events.findIndex((event) => event.startsWith('verb'));
          const lastKill = events.reduce(
            (last, event, index) => (event.startsWith('kill') ? index : last),
            -1
          );
          if (firstVerb >= 0) expect(lastKill).toBeLessThan(firstVerb);
          // Live sessions found by the resolver are killed, on this task's scope and host.
          const hostRef = formatHostRef(expectedHost);
          if (s.hasSessions && s.cleanup !== 'resolve-throws') {
            expect(kills[0]).toBe(`acp:${ids.task}:${hostRef}:acp-1`);
          }
          if (s.hasSessions && s.cleanup === 'ok') {
            expect(kills).toEqual([
              `acp:${ids.task}:${hostRef}:acp-1`,
              `terminals:${ids.task}:${hostRef}:term-1`,
            ]);
          }

          // Host removal: only for an owned, unshared worktree the caller did not decline,
          // on the workspace's own host.
          expect(events).not.toContain('delete-workspace');
          if (removes) {
            expect(clientHosts).toEqual([formatHostRef(expectedHost)]);
            if (s.verb !== 'client-unavailable') {
              expect(verbCalls).toEqual([
                {
                  workspaceId: ids.workspace,
                  deleteBranch: s.deleteBranch ?? false,
                  ...(s.deleteBranch && { branch: ids.workspace.replace('workspace', 'branch') }),
                },
              ]);
              expect(events.at(-1)).toBe('verb-end');
            }
          } else {
            expect(clientHosts).toEqual([]);
            expect(verbCalls).toEqual([]);
          }
        }),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );

  it(
    'archive waits for its teardown, never fails because of it, and never removes the workspace',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom('ok' as const, 'error' as const, 'timeout' as const, 'throws' as const),
          fc.boolean(),
          async (outcome, hasWorkspace) => {
            const { ids, workspaceId } = await seed({
              workspace: hasWorkspace ? 'owned-worktree' : 'none',
              repositoryHost: 'local',
              workspaceHost: 'local',
              shared: false,
              deleteWorktree: undefined,
              deleteBranch: undefined,
              hasSessions: true,
              cleanup: 'ok',
              verb: 'ok',
            });
            const gate = deferred();
            const calls: Array<[string, string, string | undefined]> = [];
            let teardownSettled = false;
            const sessions = {
              teardownTask: async (taskId: string, mode: string = 'terminate', ws?: string) => {
                calls.push([taskId, mode, ws]);
                await gate.promise;
                teardownSettled = true;
                if (outcome === 'throws') throw new Error('host disconnected');
                if (outcome === 'ok') return { success: true as const, data: undefined };
                return {
                  success: false as const,
                  error:
                    outcome === 'timeout'
                      ? { type: 'timeout' as const, message: 'slow', timeout: 1 }
                      : { type: 'error' as const, message: 'teardown failed' },
                };
              },
            };
            let settled = false;
            const pending = archiveTask(fixture.db, sessions as never, ids.project, ids.task, {
              capture: () => undefined,
            }).finally(() => {
              settled = true;
            });
            try {
              await flush();
              expect(settled, 'archive resolved before its teardown finished').toBe(false);
            } finally {
              gate.resolve();
            }
            await expect(pending).resolves.toBeUndefined();
            expect(teardownSettled).toBe(true);
            expect(calls).toEqual([[ids.task, 'archive', workspaceId ?? undefined]]);
            // Both rows are still there: archived, not deleted, and the workspace still tracked.
            const [row] = await fixture.db.select().from(tasks).where(eq(tasks.id, ids.task));
            expect(row, 'archived task row').toBeDefined();
            expect(row!.archivedAt).not.toBeNull();
            if (workspaceId) {
              const [ws] = await fixture.db
                .select()
                .from(workspaces)
                .where(eq(workspaces.id, workspaceId));
              expect(ws, 'archived task workspace row').toBeDefined();
              expect(ws!.untrackedAt).toBeNull();
            }
          }
        ),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});
