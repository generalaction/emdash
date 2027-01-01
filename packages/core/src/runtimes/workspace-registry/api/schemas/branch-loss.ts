import { z } from 'zod';

export const countBranchOnlyCommitsInputSchema = z.object({
  workspaces: z.array(z.object({ workspaceId: z.string().min(1), branch: z.string().min(1) })),
});
export type CountBranchOnlyCommitsInput = z.infer<typeof countBranchOnlyCommitsInputSchema>;

export const branchOnlyCommitsSchema = z.object({
  commits: z.number().int().nonnegative(),
  workspaceIds: z.array(z.string()),
});
export type BranchOnlyCommits = z.infer<typeof branchOnlyCommitsSchema>;
