import { z } from 'zod';
import { safeGitRevisionSchema } from '#runtimes/git/api/checkout/schemas';
import { gitOperationCredentialsSchema, safeGitRemoteUrlSchema } from '#runtimes/git/api/schemas';
import { repositorySelectorSchema } from '#runtimes/git/api/selectors';

/**
 * Repository subdomain schemas: the input shapes for repository-scoped jobs
 * (fetch / fetch-PR). The worktree descriptor (`checkoutInfoSchema`)
 * is cross-cutting and lives in `../api/schemas`.
 */

export const fetchPrForReviewOptionsSchema = z.object({
  prNumber: z.number().int(),
  /** Request head ref fetched from configuredRemote, including for fork requests. */
  sourceRef: z.string().optional(),
  headRefName: z.string(),
  headRepositoryUrl: safeGitRemoteUrlSchema,
  localBranch: z.string(),
  isFork: z.boolean(),
  /**
   * The effective base remote, resolved by the caller (blessed resolver;
   * spec: github-git-settings §2) — this layer never invents one. Fork requests
   * without sourceRef fetch through a dedicated fork remote.
   */
  configuredRemote: safeGitRevisionSchema,
});
export type FetchPrForReviewOptions = z.infer<typeof fetchPrForReviewOptionsSchema>;

// -- Job inputs --

export const fetchJobInputSchema = repositorySelectorSchema.extend({
  remote: safeGitRevisionSchema.optional(),
  refspec: safeGitRevisionSchema.optional(),
  force: z.boolean().optional(),
  /** Pass --no-tags: fetch only the refspec, without following or creating tags. */
  noTags: z.boolean().optional(),
  credentials: gitOperationCredentialsSchema.optional(),
});
export type FetchJobInput = z.infer<typeof fetchJobInputSchema>;

export const fetchPrForReviewJobInputSchema = repositorySelectorSchema.extend({
  options: fetchPrForReviewOptionsSchema,
  credentials: gitOperationCredentialsSchema.optional(),
});
export type FetchPrForReviewJobInput = z.infer<typeof fetchPrForReviewJobInputSchema>;
