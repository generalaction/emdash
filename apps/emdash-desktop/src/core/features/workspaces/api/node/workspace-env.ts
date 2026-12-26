import { basePortFor, scriptTaskSlug } from '@emdash/core/runtimes/scripts/api';

export interface TaskEnvContext {
  taskId: string;
  taskName: string;
  taskPath: string;
  projectPath: string;
  /**
   * The effective default branch from the blessed resolver; `null`/absent when
   * the repository has none (the env var is then omitted rather than invented).
   */
  defaultBranch?: string | null;
}

export function getTaskEnvVars(ctx: TaskEnvContext): Record<string, string> {
  const taskName = scriptTaskSlug(ctx.taskName) || 'task';
  return {
    EMDASH_TASK_ID: ctx.taskId,
    EMDASH_TASK_NAME: taskName,
    EMDASH_TASK_PATH: ctx.taskPath,
    EMDASH_ROOT_PATH: ctx.projectPath,
    ...(ctx.defaultBranch ? { EMDASH_DEFAULT_BRANCH: ctx.defaultBranch } : {}),
    EMDASH_PORT: String(basePortFor(ctx.taskPath)),
  };
}
