import { z } from 'zod';
import { safeGitRevisionSchema } from '#runtimes/git/api/checkout/schemas';
import { gitOperationCredentialsSchema } from '#runtimes/git/api/schemas';
import { repositorySelectorSchema } from '#runtimes/git/api/selectors';

/**
 * Repository subdomain schemas: the input shapes for repository-scoped jobs
 * (fetch). The worktree descriptor (`checkoutInfoSchema`)
 * is cross-cutting and lives in `../api/schemas`.
 */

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
