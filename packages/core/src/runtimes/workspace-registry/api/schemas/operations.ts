import { z } from 'zod';

/**
 * Durable trace of the last failed removal attempt (ADR 0006): written by the delete
 * verbs before they return a failure; removed with the record on success — no explicit
 * clear. `stage` names the removal step that failed ('teardown' | 'remove' |
 * 'unregister'); `class` is host-decided — 'transient' failures ride silent sweep
 * retries, 'terminal' ones stop auto-retry and need user attention. The client never
 * classifies.
 */
export const workspaceRemovalAttemptSchema = z.object({
  stage: z.string(),
  class: z.enum(['transient', 'terminal']),
  message: z.string(),
  at: z.number(),
});
export type WorkspaceRemovalAttempt = z.infer<typeof workspaceRemovalAttemptSchema>;

export const deleteWorkspaceInputSchema = z.object({
  workspaceId: z.string().min(1),
});
export type DeleteWorkspaceInput = z.infer<typeof deleteWorkspaceInputSchema>;

export const deleteWorktreeInputSchema = z.object({
  workspaceId: z.string().min(1),
  /**
   * Also delete the branch the worktree was created with. A branch checked out there later is
   * never deleted.
   */
  deleteBranch: z.boolean().default(false),
  /** That branch, for a record that does not know its own creation (registered or adopted). */
  branch: z.string().min(1).optional(),
});
export type DeleteWorktreeInput = z.infer<typeof deleteWorktreeInputSchema>;

export const updateWorktreeInputSchema = z.object({
  workspaceId: z.string().min(1),
  remote: z.string().min(1),
  sourceRef: z.string().min(1),
});
export type UpdateWorktreeInput = z.infer<typeof updateWorktreeInputSchema>;

/**
 * Explicit "refresh now": rescans one workspace, or the whole host when workspaceId is
 * omitted.
 */
export const refreshWorkspacesInputSchema = z.object({
  workspaceId: z.string().min(1).optional(),
});
export type RefreshWorkspacesInput = z.infer<typeof refreshWorkspacesInputSchema>;
