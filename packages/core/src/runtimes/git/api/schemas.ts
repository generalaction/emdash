import { z } from 'zod';
import { gitCredentialChannelSchema } from '#primitives/git-credentials/api';
import { hostAbsolutePathSchema } from '#primitives/path/api';

/**
 * Operation-scoped emdash credential-helper context for network jobs
 * (spec: github-git-settings §4): a per-operation channel to the desktop
 * credential server plus the normalized HTTPS host it answers for. Carries
 * only the loopback channel — never token material. Absent = native
 * credential behavior.
 */
export const gitOperationCredentialsSchema = gitCredentialChannelSchema.extend({
  host: z.string().min(1),
});
export type GitOperationCredentials = z.infer<typeof gitOperationCredentialsSchema>;

export const ensureRepositoryOptionsSchema = z.object({
  initIfMissing: z.boolean().optional(),
});
export type EnsureRepositoryOptions = z.infer<typeof ensureRepositoryOptionsSchema>;

export const gitRepositoryInfoSchema = z.object({
  kind: z.literal('repository'),
  rootPath: hostAbsolutePathSchema,
  baseRef: z.string(),
});
export type GitRepositoryInfo = z.infer<typeof gitRepositoryInfoSchema>;

// Success data of the fallible `inspectPath`: repository/not-repository are
// answers; a failed inspection is the verb's declared error.
export const gitPathInspectionSchema = z.discriminatedUnion('kind', [
  gitRepositoryInfoSchema,
  z.object({ kind: z.literal('not-repository'), path: hostAbsolutePathSchema }),
]);
export type GitPathInspection = z.infer<typeof gitPathInspectionSchema>;

export const trustRepositoryInputSchema = z.object({
  path: hostAbsolutePathSchema,
  /** The value Git suggested for `path` and the user confirmed; the host re-derives it. */
  safeDirectory: z.string(),
});
export type TrustRepositoryInput = z.infer<typeof trustRepositoryInputSchema>;

// `added` is false when Git already accepts the repository and nothing was written.
export const trustRepositoryResultSchema = z.object({ added: z.boolean() });
export type TrustRepositoryResult = z.infer<typeof trustRepositoryResultSchema>;

export const safeGitRemoteUrlSchema = z
  .string()
  .min(1)
  .refine((value) => !value.startsWith('-'), 'Git remote URLs must not start with a dash');

export const cloneRepositoryJobInputSchema = z.object({
  repositoryUrl: safeGitRemoteUrlSchema,
  targetPath: hostAbsolutePathSchema,
  credentials: gitOperationCredentialsSchema.optional(),
});
export type CloneRepositoryJobInput = z.infer<typeof cloneRepositoryJobInputSchema>;

export const transferProgressSchema = z.object({
  phase: z.string(),
  percent: z.number().int().min(0).max(100).optional(),
  objects: z
    .object({
      done: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    })
    .optional(),
  detail: z.string().optional(),
});
export type GitTransferProgress = z.infer<typeof transferProgressSchema>;
