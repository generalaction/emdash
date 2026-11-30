import { z } from 'zod';
import { gitFilePathSchema } from '#runtimes/git/api/checkout/schemas';

export const gitStatusCodeSchema = z.enum([
  'unmodified',
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'type-changed',
  'untracked',
  'ignored',
  'unmerged',
]);
export type GitStatusCode = z.infer<typeof gitStatusCodeSchema>;

/**
 * Line count and binary flag of an untracked file, computed on the host from a bounded
 * prefix of the file. `lines` is null for binary files, files over the size limit and
 * anything that is not a regular file. Added in protocol 12.4; older hosts omit it.
 */
export const untrackedFileStatsSchema = z.object({
  lines: z.number().int().nonnegative().nullable(),
  binary: z.boolean(),
});
export type UntrackedFileStats = z.infer<typeof untrackedFileStatsSchema>;

export const fileGitStatusSchema = z.object({
  path: gitFilePathSchema,
  index: gitStatusCodeSchema,
  worktree: gitStatusCodeSchema,
  origPath: gitFilePathSchema.optional(),
  isConflicted: z.boolean(),
  untrackedStats: untrackedFileStatsSchema.optional(),
});
export type FileGitStatus = z.infer<typeof fileGitStatusSchema>;

export const checkoutOperationSchema = z.enum([
  'none',
  'merge',
  'rebase',
  'cherry-pick',
  'revert',
  'bisect',
]);
export type CheckoutOperation = z.infer<typeof checkoutOperationSchema>;

export const checkoutStatusSummarySchema = z.object({
  staged: z.number().int().nonnegative(),
  unstaged: z.number().int().nonnegative(),
  conflicted: z.number().int().nonnegative(),
  untracked: z.number().int().nonnegative(),
});
export type CheckoutStatusSummary = z.infer<typeof checkoutStatusSummarySchema>;

/** Flat checkout-relative status snapshot for one checkout. */
export const checkoutStatusStateSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ok'),
    entries: z.record(gitFilePathSchema, fileGitStatusSchema),
    summary: checkoutStatusSummarySchema,
    operation: checkoutOperationSchema,
  }),
  z.object({ kind: z.literal('too-many-files') }),
  z.object({ kind: z.literal('error'), message: z.string() }),
]);

export type CheckoutStatusState = z.infer<typeof checkoutStatusStateSchema>;
