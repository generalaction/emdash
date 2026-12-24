import z from 'zod';

export const EMDASH_CONFIG_FILE = '.emdash.json';

export function isEmdashConfigPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  return normalized === EMDASH_CONFIG_FILE || normalized.endsWith(`/${EMDASH_CONFIG_FILE}`);
}

const preservePatternsSchema = z
  .array(z.string())
  .transform((patterns) => patterns.filter((pattern) => pattern !== EMDASH_CONFIG_FILE));

export const emdashScriptsConfigSchema = z.object({
  prepare: z.string().optional(),
  setup: z.string().optional(),
  run: z.string().optional(),
  teardown: z.string().optional(),
});

/**
 * Stale keys from retired features (e.g. `excludePatterns`) are silently stripped by
 * the non-strict object parse, so old `.emdash.json` files keep parsing cleanly.
 */
export const emdashConfigSchema = z.object({
  /** Gitignored files deliberately carried into new worktrees; empty unless configured. */
  preservePatterns: preservePatternsSchema.optional(),
  shellSetup: z.string().optional(),
  scripts: emdashScriptsConfigSchema.optional(),
});

export const EMDASH_EXECUTABLE_FIELDS = [
  'prepare',
  'setup',
  'run',
  'teardown',
  'shellSetup',
] as const;
export type EmdashExecutableField = (typeof EMDASH_EXECUTABLE_FIELDS)[number];

/** The commands an `.emdash.json` contributes. A field that runs nothing is absent. */
export const emdashExecutableConfigSchema = z.object({
  prepare: z.string().optional(),
  setup: z.string().optional(),
  run: z.string().optional(),
  teardown: z.string().optional(),
  shellSetup: z.string().optional(),
});
export type EmdashExecutableConfig = z.infer<typeof emdashExecutableConfigSchema>;

/** Collects the commands of a config verbatim; blank ones are the same as missing ones. */
export function emdashExecutableConfig(
  config: Pick<EmdashConfig, 'scripts' | 'shellSetup'>
): EmdashExecutableConfig {
  const executable: EmdashExecutableConfig = {};
  for (const field of EMDASH_EXECUTABLE_FIELDS) {
    const value = field === 'shellSetup' ? config.shellSetup : config.scripts?.[field];
    if (value?.trim()) executable[field] = value;
  }
  return executable;
}

export function sameExecutableConfig(
  left: EmdashExecutableConfig,
  right: EmdashExecutableConfig
): boolean {
  return EMDASH_EXECUTABLE_FIELDS.every((field) => left[field] === right[field]);
}

/** Whether a resolved project config would run any command that came from `.emdash.json`. */
export function runsTeamCommands(
  resolved: Partial<Record<EmdashExecutableField, { value: string; from: string }>>
): boolean {
  return EMDASH_EXECUTABLE_FIELDS.some((field) => {
    const command = resolved[field];
    return command?.from === 'team' && command.value.trim() !== '';
  });
}

export type EmdashConfig = z.infer<typeof emdashConfigSchema>;
export type EmdashScriptsConfig = z.infer<typeof emdashScriptsConfigSchema>;

export type ParseEmdashConfigResult =
  | { success: true; data: EmdashConfig }
  | { success: false; data: EmdashConfig; error: unknown };

export function defaultEmdashConfig(): EmdashConfig {
  return emdashConfigSchema.parse({});
}

export function parseEmdashConfig(content: string): ParseEmdashConfigResult {
  try {
    return { success: true, data: emdashConfigSchema.parse(JSON.parse(content)) };
  } catch (error) {
    return { success: false, data: defaultEmdashConfig(), error };
  }
}
