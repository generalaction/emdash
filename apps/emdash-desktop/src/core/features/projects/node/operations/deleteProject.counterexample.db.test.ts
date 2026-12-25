/**
 * COUNTEREXAMPLE (invariants/5, P1): an interrupted project delete is never completed.
 *
 * Invariant: once `deleteProject` tombstones a project (`deleted_at` set), the project
 * row and every row that points at it are eventually removed — by this call or by a retry.
 *
 * `deleteProject` is a sequence of awaits after the tombstone (per-task session kill
 * over the runtime broker, host worktree removal, mementos). If the process exits at any
 * of them (quit has an 8 s hard deadline; a crash; a hung SSH host), the row stays
 * tombstoned. Every reader filters `deleted_at IS NULL`, so the project disappears from
 * the app, and a retry answers `project-not-found`. Nothing on boot resumes it (search:
 * `isNotNull(projects.deletedAt)` has no hits in src). The remaining task rows, project
 * settings and workspace rows stay forever.
 *
 * This test FAILS on main (5ef15eacb0) by design; it passes with the fix for #3595.
 */
import type { Logger } from '@emdash/shared/logger';
import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import { projects, tasks } from '@core/services/app-db/node/schema';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { deleteProject, type ProjectDeletionDependencies } from './deleteProject';

describe('counterexample P1: interrupted project deletion', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => {
    fixture.close();
  });

  async function seedProject(): Promise<void> {
    await fixture.db.insert(workspaces).values({
      id: 'repo-root',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/repo',
    });
    fixture.sqlite
      .prepare(
        `INSERT INTO projects (id, name, repository_workspace_id) VALUES ('project-1', 'Project', 'repo-root')`
      )
      .run();
    await fixture.db.insert(tasks).values([
      { id: 'task-1', projectId: 'project-1', name: 'Task 1', status: 'in_progress' },
      { id: 'task-2', projectId: 'project-1', name: 'Task 2', status: 'in_progress' },
    ]);
  }

  function makeDependencies(killAcp: () => Promise<void>): ProjectDeletionDependencies {
    const registry = {
      deleteWorktree: vi.fn(async () => ({ success: true as const, data: undefined })),
      deleteWorkspace: vi.fn(async () => ({ success: true as const, data: undefined })),
    };
    return {
      db: fixture.db,
      runtimes: {
        client: vi.fn(async () => ({
          success: true as const,
          data: { workspaceRegistry: registry },
        })),
      } as unknown as ProjectDeletionDependencies['runtimes'],
      automations: { removeProjectDeployments: vi.fn(async () => {}) },
      getMementosRuntimeClient: async () =>
        ({
          deleteBySubject: vi.fn(async () => ({ success: true as const, data: undefined })),
          deleteOrphans: vi.fn(async () => ({ success: true as const, data: undefined })),
        }) as unknown as MementosRuntimeClient,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger,
      hosts: { lease: () => {}, requireReady: () => ({ success: false }) as never },
      projects: { invalidate: vi.fn(async () => {}) },
      pullRequests: { deleteProjectData: vi.fn(async () => {}) },
      sessionCleanup: {
        resolve: vi.fn(async () => ({
          acpConversationIds: ['c'],
          tuiConversationIds: [],
          terminalSessionIds: [],
          tmuxSessionIdentities: [],
        })),
        killAcp: vi.fn(killAcp),
        killTerminals: vi.fn(async () => {}),
      },
      telemetry: { capture: vi.fn() },
    };
  }

  it('a retry after the process died mid-cascade finishes the delete', async () => {
    await seedProject();
    // Run 1: the process dies while the second task's sessions are being killed
    // (modelled as an await that never settles; the promise is abandoned).
    let kills = 0;
    let reachedSecondKill!: () => void;
    const died = new Promise<void>((resolve) => (reachedSecondKill = resolve));
    void deleteProject(
      makeDependencies(() => {
        kills += 1;
        if (kills === 2) {
          reachedSecondKill();
          return new Promise<void>(() => {});
        }
        return Promise.resolve();
      }),
      'project-1'
    );
    await died;

    // Run 2 (after restart): a fresh module instance models the new process, whose
    // in-memory state (the in-flight guard) died with the old one.
    vi.resetModules();
    const restarted = await import('./deleteProject');
    const retry = await restarted.deleteProject(
      makeDependencies(async () => {}),
      'project-1'
    );

    const leftover = {
      projects: fixture.db.select().from(projects).where(eq(projects.id, 'project-1')).all(),
      tasks: fixture.db.select({ id: tasks.id }).from(tasks).all(),
    };
    expect({ retry: retry.success, leftover }).toEqual({
      retry: true,
      leftover: { projects: [], tasks: [] },
    });
  });
});
