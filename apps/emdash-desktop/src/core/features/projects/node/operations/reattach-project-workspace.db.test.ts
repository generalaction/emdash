import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { err, ok } from '@emdash/shared';
import { WireError } from '@emdash/wire/rpc';
import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import { projects } from '@core/services/app-db/node/schema';
import { reattachProjectWorkspace } from './reattach-project-workspace';

function hostRecord(id: string, path: string): WorkspaceRecord {
  return {
    id,
    kind: 'repository',
    path,
    parentId: null,
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lifecycle: null,
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastObservedAt: 1,
    config: null,
    runtime: null,
  };
}

describe('reattachProjectWorkspace', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    await fixture.db.insert(workspaces).values({
      id: 'repo-1',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/projects/alpha',
      observedStatus: 'missing',
    });
    await fixture.db.insert(projects).values({
      id: 'project-1',
      name: 'Alpha',
      repositoryWorkspaceId: 'repo-1',
    });
  });

  afterEach(() => fixture.close());

  it('recreates the missing workspace record at the stored project path and invalidates attachment', async () => {
    const stat = vi.fn(async () => ok({ type: 'directory' as const }));
    const restoreWorkspace = vi.fn(async (input: { workspaceId: string; path: string }) =>
      ok(hostRecord(input.workspaceId, input.path))
    );
    const runtimes = {
      client: vi.fn(async () =>
        ok({
          files: { fs: { stat } },
          workspaceRegistry: { restoreWorkspace },
        })
      ),
    } as unknown as Pick<RuntimeBroker, 'client'>;
    const invalidate = vi.fn(async () => undefined);

    const result = await reattachProjectWorkspace(
      { db: fixture.db, runtimes, projects: { invalidate } },
      'project-1'
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      id: 'project-1',
      path: '/projects/alpha',
      repositoryWorkspaceId: 'repo-1',
    });
    expect(restoreWorkspace).toHaveBeenCalledWith({
      workspaceId: 'repo-1',
      path: '/projects/alpha',
    });
    expect(
      fixture.db.select().from(workspaces).where(eq(workspaces.id, 'repo-1')).get()
    ).toMatchObject({
      path: '/projects/alpha',
      observedStatus: 'present',
      untrackedAt: null,
    });
    expect(invalidate).toHaveBeenCalledWith('project-1', 'relink');
  });

  it('translates project workspace identity when the host already registered that folder under another id', async () => {
    const stat = vi.fn(async () => ok({ type: 'directory' as const }));
    const restoreWorkspace = vi.fn(async (input: { workspaceId: string; path: string }) =>
      ok(hostRecord('canonical-repo', input.path))
    );
    const runtimes = {
      client: vi.fn(async () =>
        ok({
          files: { fs: { stat } },
          workspaceRegistry: { restoreWorkspace },
        })
      ),
    } as unknown as Pick<RuntimeBroker, 'client'>;
    const invalidate = vi.fn(async () => undefined);

    const result = await reattachProjectWorkspace(
      { db: fixture.db, runtimes, projects: { invalidate } },
      'project-1'
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.repositoryWorkspaceId).toBe('canonical-repo');
    expect(
      fixture.db.select().from(projects).where(eq(projects.id, 'project-1')).get()
        ?.repositoryWorkspaceId
    ).toBe('canonical-repo');
    expect(invalidate).toHaveBeenCalledWith('project-1', 'relink');
  });

  it('returns path-not-found without modifying the database when the folder is missing', async () => {
    const stat = vi.fn(async () => err({ type: 'not-found' as const }));
    const restoreWorkspace = vi.fn();
    const runtimes = {
      client: vi.fn(async () =>
        ok({
          files: { fs: { stat } },
          workspaceRegistry: { restoreWorkspace },
        })
      ),
    } as unknown as Pick<RuntimeBroker, 'client'>;
    const invalidate = vi.fn(async () => undefined);

    const result = await reattachProjectWorkspace(
      { db: fixture.db, runtimes, projects: { invalidate } },
      'project-1'
    );

    expect(result).toEqual(
      err({
        type: 'path-not-found',
        path: '/projects/alpha',
        message: 'Folder not found: /projects/alpha',
      })
    );
    expect(restoreWorkspace).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('preserves the Host record when a replay resolves to a folder claimed by another project', async () => {
    await fixture.db.insert(workspaces).values({
      id: 'repo-2',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/projects/beta',
      observedStatus: 'present',
    });
    await fixture.db.insert(projects).values({
      id: 'project-2',
      name: 'Beta',
      repositoryWorkspaceId: 'repo-2',
    });

    const stat = vi.fn(async () => ok({ type: 'directory' as const }));
    const restoreWorkspace = vi.fn(async () => ok(hostRecord('repo-1', '/projects/beta')));
    const deleteWorkspace = vi.fn(async () => ok(undefined));
    const runtimes = {
      client: vi.fn(async () =>
        ok({
          files: { fs: { stat } },
          workspaceRegistry: { restoreWorkspace, deleteWorkspace },
        })
      ),
    } as unknown as Pick<RuntimeBroker, 'client'>;
    const invalidate = vi.fn(async () => undefined);

    const result = await reattachProjectWorkspace(
      { db: fixture.db, runtimes, projects: { invalidate } },
      'project-1'
    );

    expect(result).toEqual(
      err({
        type: 'reattach-failed',
        message: 'The stored workspace folder now resolves to a different path.',
      })
    );
    expect(deleteWorkspace).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(
      fixture.db.select().from(workspaces).where(eq(workspaces.id, 'repo-1')).get()
    ).toMatchObject({ path: '/projects/alpha', observedStatus: 'missing' });
  });

  it('reports that an older Host needs an upgrade and leaves its registry untouched', async () => {
    const restoreWorkspace = vi
      .fn()
      .mockRejectedValue(new WireError('UNKNOWN_PROCEDURE', 'Missing restoreWorkspace'));
    const createWorkspace = vi.fn();
    const runtimes = {
      client: async () =>
        ok({
          files: {
            fs: { stat: async () => ok({ type: 'directory' as const }) },
          },
          workspaceRegistry: { restoreWorkspace, createWorkspace },
        }),
    } as unknown as Pick<RuntimeBroker, 'client'>;
    const invalidate = vi.fn();

    const result = await reattachProjectWorkspace(
      { db: fixture.db, runtimes, projects: { invalidate } },
      'project-1'
    );

    expect(result).toEqual(
      err({
        type: 'reattach-failed',
        message: 'Update the workspace server before re-attaching this project.',
      })
    );
    expect(restoreWorkspace).toHaveBeenCalledOnce();
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('checks for a conflicting workspace without a project before requesting a Host write', async () => {
    await fixture.db
      .update(workspaces)
      .set({ untrackedAt: '2026-11-30 00:00:00' })
      .where(eq(workspaces.id, 'repo-1'));
    await fixture.db.insert(workspaces).values({
      id: 'other-workspace',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/projects/alpha',
      observedStatus: 'present',
    });
    const restoreWorkspace = vi.fn();
    const runtimes = {
      client: async () =>
        ok({
          files: { fs: { stat: async () => ok({ type: 'directory' as const }) } },
          workspaceRegistry: { restoreWorkspace },
        }),
    } as unknown as Pick<RuntimeBroker, 'client'>;

    const result = await reattachProjectWorkspace(
      { db: fixture.db, runtimes, projects: { invalidate: vi.fn() } },
      'project-1'
    );

    expect(result).toEqual(
      err({
        type: 'reattach-failed',
        message: 'That folder conflicts with another workspace in the app database.',
      })
    );
    expect(restoreWorkspace).not.toHaveBeenCalled();
  });
});
