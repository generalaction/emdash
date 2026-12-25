/**
 * COUNTEREXAMPLE (invariants/5, P1b): deleting a project that has an automation attached
 * never completes — no interruption needed. Reproduced in the running app (main and
 * v1.2.13): the confirmation says the automation "will be detached", the delete leaves
 * the project tombstoned forever with its conversations and settings rows, the
 * automation stays attached ("Remote runtime unavailable"), and the renderer logs
 * `WireError: Runtime project '<id>' was not found`.
 *
 * Cause: `deleteProject` tombstones the row first, then `purgeProjectLocalState` calls
 * `automations.removeProjectDeployments(projectId)`, which resolves the runtime through
 * `getProjectById` — and that filters `deleted_at IS NULL`, so it throws before the
 * project row is deleted.
 *
 * This test FAILS on main (5ef15eacb0) by design; it passes with the fix for #3595.
 */
import type { Logger } from '@emdash/shared/logger';
import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationsService } from '@core/features/automations/api/node/automations-service';
import { getProjectById } from '@core/features/projects/node/operations/getProjects';
import { automations, projects } from '@core/services/app-db/node/schema';
import type { MementosRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { deleteProject, type ProjectDeletionDependencies } from './deleteProject';

describe('counterexample P1b: project delete with an attached automation', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });
  afterEach(() => fixture.close());

  it('deletes the project row and detaches the automation', async () => {
    fixture.sqlite.prepare(`INSERT INTO projects (id, name) VALUES ('project-1', 'Project')`).run();
    fixture.sqlite
      .prepare(
        `INSERT INTO automations (id, name, project_id, enabled, revision, created_at, updated_at)
         VALUES ('automation-1', 'Nightly', 'project-1', 1, 1, 0, 0)`
      )
      .run();
    const removeAutomation = vi.fn(async () => ({ success: true as const, data: undefined }));
    const service = new AutomationsService({
      buildDeployment: vi.fn() as never,
      db: fixture.db,
      runtime: {
        runtimes: {
          client: vi.fn(async () => ({
            success: true as const,
            data: { automations: { remove: removeAutomation } },
          })),
        } as never,
        getProjectById: (projectId) => getProjectById(fixture.db, projectId),
      },
    });
    const dependencies: ProjectDeletionDependencies = {
      db: fixture.db,
      runtimes: { client: vi.fn() } as never,
      automations: service,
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
        resolve: vi.fn(),
        killAcp: vi.fn(),
        killTerminals: vi.fn(),
      } as never,
      telemetry: { capture: vi.fn() },
    };

    const outcome = await deleteProject(dependencies, 'project-1').then(
      (result) => ({ result: result.success }),
      (error: unknown) => ({ threw: String(error) })
    );

    expect({
      outcome,
      projectRows: fixture.db.select().from(projects).where(eq(projects.id, 'project-1')).all()
        .length,
      automationProject: fixture.db
        .select({ projectId: automations.projectId })
        .from(automations)
        .all()[0]?.projectId,
    }).toEqual({ outcome: { result: true }, projectRows: 0, automationProject: null });
  });
});
