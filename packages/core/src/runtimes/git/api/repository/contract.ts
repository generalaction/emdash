import {
  defineContract,
  fallible,
  liveJob,
  liveModel,
  liveState,
  mutation,
} from '@emdash/wire/rpc';
import { z } from 'zod';
import { safeGitRevisionSchema } from '#runtimes/git/api/checkout/schemas';
import {
  fetchErrorSchema,
  fetchPrForReviewErrorSchema,
  gitCommandErrorSchema,
} from '#runtimes/git/api/errors';
import { gitRefsStateSchema } from '#runtimes/git/api/repository/states/refs';
import { gitRemotesStateSchema } from '#runtimes/git/api/repository/states/remotes';
import { gitWorktreesStateSchema } from '#runtimes/git/api/repository/states/worktrees';
import { transferProgressSchema } from '#runtimes/git/api/schemas';
import { safeGitRemoteUrlSchema } from '#runtimes/git/api/schemas';
import { repositorySelectorSchema } from '#runtimes/git/api/selectors';
import { fetchJobInputSchema, fetchPrForReviewJobInputSchema } from './schemas';

export const gitRepositoryContract = defineContract({
  model: liveModel({
    key: repositorySelectorSchema,
    states: {
      refs: liveState({ data: gitRefsStateSchema }),
      remotes: liveState({ data: gitRemotesStateSchema }),
    },
    mutations: {
      addRemote: mutation({
        input: z.object({ name: safeGitRevisionSchema, url: safeGitRemoteUrlSchema }),
        data: z
          .object({
            remoteAdded: z.literal(true),
            remoteListRefreshed: z.boolean(),
            refreshError: z.string().optional(),
          })
          .optional(),
        error: gitCommandErrorSchema,
      }),
      removeRemote: mutation({
        input: z.object({ name: safeGitRevisionSchema }),
        data: z.void(),
        error: gitCommandErrorSchema,
      }),
    },
  }),

  listWorktrees: fallible({
    input: repositorySelectorSchema,
    data: z.object({ worktrees: gitWorktreesStateSchema }),
    error: gitCommandErrorSchema,
  }),
  getDefaultBranch: fallible({
    input: repositorySelectorSchema.extend({ remote: safeGitRevisionSchema }),
    // Null when neither the local symbolic ref nor `remote show` knows the
    // remote HEAD — the caller's resolver owns any further inference.
    data: z.object({ branch: z.string().nullable() }),
    error: gitCommandErrorSchema,
  }),
  deletePrRef: fallible({
    input: repositorySelectorSchema.extend({ prNumber: z.number().int().positive() }),
    data: z.void(),
    error: gitCommandErrorSchema,
  }),

  fetch: liveJob({
    input: fetchJobInputSchema,
    progress: transferProgressSchema,
    result: z.void(),
    error: fetchErrorSchema,
  }),
  /** @deprecated Use fetch with a refspec. Retained for workspace-server protocol 13 clients. */
  fetchPrForReview: liveJob({
    input: fetchPrForReviewJobInputSchema,
    progress: transferProgressSchema,
    result: z.void(),
    error: fetchPrForReviewErrorSchema,
  }),
});

export type GitRepositoryContract = typeof gitRepositoryContract;
