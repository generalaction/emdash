import { log } from '@emdash/shared/logger';
import { and, eq, isNull, ne } from 'drizzle-orm';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import {
  getDeletableWorkspaceBranch,
  getProvisionedWorkspaceBranch,
} from '@core/features/workspaces/api/node/workspace-branch';
import type { DeletePreflightResult, TaskDeletePreflightItem } from '@core/primitives/tasks/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks } from '@core/services/app-db/node/schema';

const BRANCH_LOSS_TIMEOUT_MS = 10_000;

type TaskStakes = {
  item: TaskDeletePreflightItem;
  deletion?: { projectId: string; workspaceId: string; branch: string };
};

/**
 * Informed confirmation from the mirror (spec §7): dirty state, changed lines,
 * unpushed commits, and the observation stamp come straight from the synced registry
 * columns — no host round-trip. Effective Project attachment gates the
 * artifact-deletion option; offline deletion stays desktop-only.
 */
async function getTaskPreflight(
  db: AppDb,
  projects: Pick<ProjectAttachmentManager, 'requireAttached'>,
  taskId: string
): Promise<TaskStakes> {
  const noWorktreeResult: TaskStakes = {
    item: {
      taskId,
      hasWorktree: false,
      hasUncommittedChanges: false,
      hasDeletableBranch: false,
      hostReachable: true,
    },
  };

  const [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)))
    .limit(1);
  if (!task?.workspaceId) return noWorktreeResult;

  const ws = createWorkspaceRegistry(db).getLive(task.workspaceId);
  if (!ws) return noWorktreeResult;

  const provisionedBranch = getProvisionedWorkspaceBranch(ws);
  if (!provisionedBranch) return noWorktreeResult;

  const siblings = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.workspaceId, ws.id), ne(tasks.id, taskId), isNull(tasks.deletedAt)))
    .limit(1);

  const hasWorktree = siblings.length === 0;

  const deletableBranch = hasWorktree ? getDeletableWorkspaceBranch(ws) : null;
  const hasDeletableBranch = deletableBranch !== null;

  const observedGit = ws.observedGit ?? null;
  return {
    item: {
      taskId,
      hasWorktree,
      hasUncommittedChanges: hasWorktree ? (observedGit?.dirty ?? null) : false,
      hasDeletableBranch,
      changedLines: observedGit?.diffStats ?? null,
      unpushedCommits: observedGit?.ahead ?? null,
      observedAt: ws.observedAt ?? null,
      hostReachable: projects.requireAttached(task.projectId).success,
    },
    ...(deletableBranch !== null && {
      deletion: { projectId: task.projectId, workspaceId: ws.id, branch: deletableBranch },
    }),
  };
}

async function countBranchLoss(
  projects: Pick<ProjectAttachmentManager, 'requireAttached'>,
  stakes: TaskStakes[]
): Promise<DeletePreflightResult['branchLoss']> {
  const deletions = stakes.flatMap(({ item, deletion }) =>
    deletion ? [{ taskId: item.taskId, ...deletion }] : []
  );
  const loss = { commits: 0, taskIds: [] as string[] };
  const byProject = new Map<string, typeof deletions>();
  for (const d of deletions) byProject.set(d.projectId, [...(byProject.get(d.projectId) ?? []), d]);
  for (const [projectId, workspaces] of byProject) {
    const attached = projects.requireAttached(projectId);
    if (!attached.success) return null;
    try {
      const counted = await attached.data.workspaceRegistry.countBranchOnlyCommits(
        {
          workspaces: workspaces.map(({ workspaceId, branch }) => ({ workspaceId, branch })),
        },
        { timeoutMs: BRANCH_LOSS_TIMEOUT_MS }
      );
      if (!counted) return null;
      loss.commits += counted.commits;
      loss.taskIds.push(
        ...workspaces.flatMap((w) =>
          counted.workspaceIds.includes(w.workspaceId) ? [w.taskId] : []
        )
      );
    } catch (error) {
      log.warn('Failed to count branch-only commits', { error, projectId });
      return null;
    }
  }
  return loss;
}

export async function getDeletePreflight(
  db: AppDb,
  projects: Pick<ProjectAttachmentManager, 'requireAttached'>,
  taskIds: string[]
): Promise<DeletePreflightResult> {
  const stakes = await Promise.all(taskIds.map((id) => getTaskPreflight(db, projects, id)));
  return {
    tasks: stakes.map(({ item }) => item),
    branchLoss: await countBranchLoss(projects, stakes),
  };
}
