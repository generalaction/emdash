import { z } from 'zod';
import { isSkillFolderName, isValidSkillName, skillNameProblem } from './validation';

/** The refusal for an invalid skill name, saying when Windows reserves it. */
const invalidName = (name: unknown) =>
  typeof name === 'string' && skillNameProblem(name) === 'This name is reserved by Windows.'
    ? 'Invalid skill name (reserved by Windows)'
    : 'Invalid skill name';

/** A skill name as stored on disk: one plain path segment, see `isValidSkillName`. */
export const skillNameSchema = z.string().refine(isValidSkillName, {
  error: (issue) => invalidName(issue.input),
});

/** The folder of an existing skill: one path segment naming a direct child, see `isSkillFolderName`. */
export const skillFolderNameSchema = z.string().refine(isSkillFolderName, {
  message: 'Invalid skill folder name',
});

export const skillFrontmatterSchema = z.object({
  name: z.string(),
  description: z.string(),
  license: z.string().optional(),
  compatibility: z.string().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  'allowed-tools': z.string().optional(),
});

const names = z.array(z.string());

export const catalogSkillSchema = z.object({
  id: z.string(),
  installId: z.string().optional(),
  displayName: z.string(),
  description: z.string(),
  source: z.enum(['openai', 'anthropic', 'skillssh', 'local']),
  sourceUrl: z.string().optional(),
  iconUrl: z.string().optional(),
  brandColor: z.string().optional(),
  defaultPrompt: z.string().optional(),
  sourceRef: z.string().optional(),
  catalogSkillId: z.string().optional(),
  skillShPath: z.string().optional(),
  installs: z.number().optional(),
  skillMdContent: z.string().optional(),
  frontmatter: skillFrontmatterSchema,
  installed: z.boolean(),
  localPath: z.string().optional(),
  /** Agent skill folders that link to this skill, and those left alone (a different entry). */
  agentLinks: z.object({ linked: names, skipped: names, failed: names }).optional(),
});

export const catalogIndexSchema = z.object({
  version: z.number(),
  lastUpdated: z.string(),
  skills: z.array(catalogSkillSchema),
});

export const skillInstallPayloadSchema = z
  .object({
    id: z.string(),
    installId: skillNameSchema.optional(),
    skillMdContent: z.string(),
    source: z.enum(['openai', 'anthropic', 'skillssh', 'local']).optional(),
    sourceRef: z.string().optional(),
    catalogSkillId: z.string().optional(),
    skillShPath: z.string().optional(),
    iconUrl: z.string().optional(),
  })
  .refine((payload) => isValidSkillName(payload.installId ?? payload.id), {
    error: (issue) => {
      const payload = issue.input as { id?: unknown; installId?: unknown };
      return invalidName(payload.installId ?? payload.id);
    },
  });

export type SkillInstallPayload = z.infer<typeof skillInstallPayloadSchema>;

export const createSkillInputSchema = z.object({
  name: skillNameSchema,
  description: z.string(),
  content: z.string().optional(),
});
export type CreateSkillInput = z.infer<typeof createSkillInputSchema>;
