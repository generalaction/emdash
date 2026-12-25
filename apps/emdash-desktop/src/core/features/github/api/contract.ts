import { defineContract, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import type { GitHubImportCliAccountsResponse, GitHubOwner } from '@core/primitives/github/api';

export type ActionResult = { success: true } | { success: false; error: string };
export type OwnersResult =
  | { success: true; owners: GitHubOwner[] }
  | { success: false; error: string };
export type CreateRepositoryResult =
  | {
      success: true;
      repoUrl: string;
      cloneUrl: string;
      nameWithOwner: string;
      defaultBranch: string;
    }
  | { success: false; error: string };

const voidInput = z.void();

export const githubDomain = 'github' as const;

export const githubContract = defineContract({
  importCliAccounts: procedure({
    input: voidInput,
    output: z.custom<GitHubImportCliAccountsResponse>(),
  }),
  getOwners: procedure({
    input: z.object({ accountId: z.string().optional() }),
    output: z.custom<OwnersResult>(),
  }),
  createRepository: procedure({
    input: z.object({
      name: z.string(),
      owner: z.string(),
      description: z.string().optional(),
      isPrivate: z.boolean(),
      visibility: z.enum(['public', 'private']).optional(),
      accountId: z.string().nullable().optional(),
      initializeWithReadme: z.boolean().optional(),
    }),
    output: z.custom<CreateRepositoryResult>(),
  }),
  deleteRepository: procedure({
    input: z.object({
      owner: z.string(),
      name: z.string(),
      accountId: z.string().nullable().optional(),
    }),
    output: z.custom<ActionResult>(),
  }),
});
