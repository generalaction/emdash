import { err, type Result } from '@emdash/shared';
import { z } from 'zod';
import {
  parsePortableRelativePath,
  resultTransform,
  type PathError,
  type PortableRelativePath,
} from '#primitives/path/api';
import { gitBranchRefSchema } from '#runtimes/git/api/repository/states/refs';
import { gitOperationCredentialsSchema } from '#runtimes/git/api/schemas';
import { checkoutSelectorSchema } from '#runtimes/git/api/selectors';

/**
 * Checkout subdomain schemas: the read/diff/history vocabulary and the option
 * shapes for checkout mutations and jobs. Object refs reference the repository's
 * branch model (a checkout resolves refs against its repository).
 */

export const gitChangeStatusSchema = z.enum([
  'added',
  'modified',
  'deleted',
  'renamed',
  'conflicted',
]);
export type GitChangeStatus = z.infer<typeof gitChangeStatusSchema>;

/**
 * Parses a checkout-relative path as Git names it. Git separates directories with `/` on every
 * host, so a backslash is part of a file name: `\\notes.txt` is a file in the checkout root,
 * not a UNC share. Such a name is parsed as `./<name>`, which keeps every other portable path
 * rule. Hosts whose separator is a backslash still refuse these names before running Git.
 */
export function parseGitFilePath(input: string): Result<PortableRelativePath, PathError> {
  if (!input.startsWith('\\\\')) return parsePortableRelativePath(input);
  const parsed = parsePortableRelativePath(`./${input}`);
  return parsed.success ? parsed : err({ ...parsed.error, input });
}

export const gitFilePathSchema = z
  .string()
  .transform(resultTransform(parseGitFilePath))
  .refine((path) => path.length > 0, 'Git file path must not be empty');
export type GitFilePath = z.infer<typeof gitFilePathSchema>;

/** Paths within a checkout use the portable, checkout-relative path vocabulary. */
export const gitChangeSchema = z.object({
  path: gitFilePathSchema,
  status: gitChangeStatusSchema,
  additions: z.number().int(),
  deletions: z.number().int(),
  indexOid: z.string().optional(),
});
export type GitChange = z.infer<typeof gitChangeSchema>;

export const commitSchema = z.object({
  hash: z.string(),
  parents: z.array(z.string()),
  subject: z.string(),
  body: z.string(),
  author: z.string(),
  /** Author date as epoch milliseconds. */
  date: z.number().int(),
  isPushed: z.boolean(),
  tags: z.array(z.string()),
});
export type Commit = z.infer<typeof commitSchema>;

export const commitFileSchema = gitChangeSchema;
export type CommitFile = z.infer<typeof commitFileSchema>;

export const gitLogResultSchema = z.object({
  commits: z.array(commitSchema),
  totalCount: z.number().int().nonnegative(),
});
export type GitLogResult = z.infer<typeof gitLogResultSchema>;

export const blameHunkSchema = z.object({
  oid: z.string(),
  author: z.string(),
  authorEmail: z.string(),
  /** Author date as epoch milliseconds. */
  date: z.number().int(),
  summary: z.string(),
  startLine: z.number().int(),
  lineCount: z.number().int(),
});
export type BlameHunk = z.infer<typeof blameHunkSchema>;

export const blameResultSchema = z.object({
  hunks: z.array(blameHunkSchema),
});
export type BlameResult = z.infer<typeof blameResultSchema>;

export const downloadMetaSchema = z.object({
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
});
export type DownloadMeta = z.infer<typeof downloadMetaSchema>;

export const diffModeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('head') }),
  z.object({ kind: z.literal('staged') }),
  z.object({ kind: z.literal('unstaged') }),
]);
export type DiffMode = z.infer<typeof diffModeSchema>;

export const safeGitRevisionSchema = z
  .string()
  .min(1)
  .refine((value) => !value.startsWith('-'), 'Git revisions must not start with a dash');
const safeGitBranchRefSchema = gitBranchRefSchema
  .refine((branch) => branch.branch.length > 0, 'Git branch names must not be empty')
  .refine(
    (branch) => branch.type !== 'remote' || branch.remote.name.length > 0,
    'Git remote names must not be empty'
  )
  .refine((branch) => {
    const ref = branch.type === 'remote' ? `${branch.remote.name}/${branch.branch}` : branch.branch;
    return !ref.startsWith('-');
  }, 'Git revisions must not start with a dash');

export const gitObjectRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('branch'), branch: safeGitBranchRefSchema }),
  z.object({ kind: z.literal('commit'), sha: safeGitRevisionSchema }),
  z.object({ kind: z.literal('tag'), name: safeGitRevisionSchema }),
]);
export type GitObjectRef = z.infer<typeof gitObjectRefSchema>;

export const gitFileSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('head') }),
  z.object({ kind: z.literal('index') }),
  z.object({ kind: z.literal('revision'), revision: gitObjectRefSchema }),
]);
export type GitFileSource = z.infer<typeof gitFileSourceSchema>;

export const mergeBaseRangeSchema = z.object({
  base: gitObjectRefSchema,
  head: gitObjectRefSchema,
});
export type MergeBaseRange = z.infer<typeof mergeBaseRangeSchema>;

export const diffTargetSchema = z.union([diffModeSchema, gitObjectRefSchema, mergeBaseRangeSchema]);
export type DiffTarget = z.infer<typeof diffTargetSchema>;

export const normalizedDiffTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('working-vs-head') }),
  z.object({ kind: z.literal('working-vs-index') }),
  z.object({ kind: z.literal('staged-vs-head') }),
  z.object({ kind: z.literal('working-vs-ref'), ref: gitObjectRefSchema }),
  z.object({ kind: z.literal('merge-base'), base: gitObjectRefSchema, head: gitObjectRefSchema }),
]);
export type NormalizedDiffTarget = z.infer<typeof normalizedDiffTargetSchema>;

export function normalizeDiffTarget(target: DiffTarget = { kind: 'head' }): NormalizedDiffTarget {
  if ('base' in target) return { kind: 'merge-base', base: target.base, head: target.head };
  if (target.kind === 'head') return { kind: 'working-vs-head' };
  if (target.kind === 'unstaged') return { kind: 'working-vs-index' };
  if (target.kind === 'staged') return { kind: 'staged-vs-head' };
  return { kind: 'working-vs-ref', ref: target };
}

export function denormalizeDiffTarget(target: NormalizedDiffTarget): DiffTarget {
  switch (target.kind) {
    case 'working-vs-head':
      return { kind: 'head' };
    case 'working-vs-index':
      return { kind: 'unstaged' };
    case 'staged-vs-head':
      return { kind: 'staged' };
    case 'working-vs-ref':
      return target.ref;
    case 'merge-base':
      return { base: target.base, head: target.head };
  }
}

export function toRefString(ref: GitObjectRef): string {
  switch (ref.kind) {
    case 'branch':
      return ref.branch.type === 'remote'
        ? `${ref.branch.remote.name}/${ref.branch.branch}`
        : ref.branch.branch;
    case 'commit':
      return ref.sha;
    case 'tag':
      return ref.name;
  }
}

export function toRangeString(range: MergeBaseRange): string {
  return `${toRefString(range.base)}...${toRefString(range.head)}`;
}

export const gitLogOptionsSchema = z.object({
  limit: z.number().int().optional(),
  skip: z.number().int().optional(),
  base: gitObjectRefSchema.optional(),
  head: gitObjectRefSchema.optional(),
});
export type GitLogOptions = z.infer<typeof gitLogOptionsSchema>;

export const gitCommitHashSchema = safeGitRevisionSchema;

export const commitOptionsSchema = z.object({
  amend: z.boolean().optional(),
  signoff: z.boolean().optional(),
  noVerify: z.boolean().optional(),
  allowEmpty: z.boolean().optional(),
});
export type CommitOptions = z.infer<typeof commitOptionsSchema>;

/**
 * A configured remote's name, never a URL or a path: no leading "-", "." or "/", no ":",
 * backslash, whitespace or NUL, and no empty, "." or ".." segment.
 */
export function isPlainRemoteName(value: string): boolean {
  if (value.length === 0 || /^[-./]/.test(value) || /[:\\\s\u0000]/.test(value)) return false;
  return !value.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
}

export const gitRemoteNameSchema = z
  .string()
  .refine(isPlainRemoteName, 'Expected the name of a configured remote');

export const pushOptionsSchema = z.object({
  remote: gitRemoteNameSchema.optional(),
  force: z.boolean().optional(),
});
export type PushOptions = z.infer<typeof pushOptionsSchema>;

export const pushJobInputSchema = checkoutSelectorSchema.extend({
  options: pushOptionsSchema.optional(),
  credentials: gitOperationCredentialsSchema.optional(),
});
export type PushJobInput = z.infer<typeof pushJobInputSchema>;

export const publishJobInputSchema = checkoutSelectorSchema.extend({
  remote: gitRemoteNameSchema,
  credentials: gitOperationCredentialsSchema.optional(),
});
export type PublishJobInput = z.infer<typeof publishJobInputSchema>;

export const pullJobInputSchema = checkoutSelectorSchema.extend({
  credentials: gitOperationCredentialsSchema.optional(),
});
export type PullJobInput = z.infer<typeof pullJobInputSchema>;
