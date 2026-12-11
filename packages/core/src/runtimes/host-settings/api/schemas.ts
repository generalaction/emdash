import { z } from 'zod';

/**
 * Per-host default settings (spec: activation-scripts-via-terminals, host settings):
 * machine-level configuration that per-project settings may override. Stored as a
 * JSON file in the host's emdash data directory — readable and editable out-of-band.
 * Unknown keys in the file are preserved on update (forward compatibility).
 */
export const hostSettingsSchema = z.object({
  /** Shell bootstrap prepended to every script run on this host (nvm, mise, ...). */
  shellSetup: z.string().optional(),
  /** Default directory that new worktrees are created under. */
  worktreeRoot: z.string().optional(),
  /** Default tmux preference for terminal sessions on this host. */
  tmux: z.boolean().optional(),
  /**
   * File-watcher exclude globs applied at files-worker spawn (restart-applied).
   * Unset means "use the code-level defaults" (DEFAULT_WATCHER_EXCLUDE); an
   * empty array is a deliberate "exclude nothing". Defaults are never written
   * to the store so "unset" stays distinct from "user chose this".
   */
  watcherExclude: z.array(z.string()).optional(),
  /**
   * Extra environment variable names that agents started on this host receive from the user's
   * shell environment, on top of the built-in allowlist. Names only: values are never stored.
   * Configured per machine and never read from a repository file.
   */
  agentEnvPassthrough: z.array(z.string()).optional(),
});

export type HostSettings = z.infer<typeof hostSettingsSchema>;

/** The wire-visible state: parsed settings plus the lenient-parse error flag. */
export const hostSettingsStateSchema = z.object({
  settings: hostSettingsSchema,
  /** True when the settings file existed but did not parse; defaults applied. */
  parseError: z.boolean(),
});

export type HostSettingsState = z.infer<typeof hostSettingsStateSchema>;

/** Same rule as `buildAllowlistedAgentEnv`, which also skips invalid names from a hand-edited file. */
const agentEnvPassthroughNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use letters, digits and _, and do not start with a digit');

/**
 * Partial update: absent fields stay untouched, `null` clears a field back to
 * "unset". Unknown keys already in the file survive the write.
 */
export const updateHostSettingsInputSchema = z.object({
  shellSetup: z.string().nullable().optional(),
  worktreeRoot: z.string().nullable().optional(),
  tmux: z.boolean().nullable().optional(),
  watcherExclude: z.array(z.string()).nullable().optional(),
  agentEnvPassthrough: z.array(agentEnvPassthroughNameSchema).nullable().optional(),
});

export type UpdateHostSettingsInput = z.infer<typeof updateHostSettingsInputSchema>;

export type ParseHostSettingsResult =
  | { success: true; data: HostSettings }
  | { success: false; data: HostSettings; error: unknown };

/**
 * Written by an update that replaced a file that did not parse; its value is the path the
 * old content was kept at. The parse warning stays on until the file is saved without it.
 */
export const UNPARSABLE_FILE_KEPT_AT_KEY = 'unparsableFileKeptAt';

/** Lenient parse: a broken file degrades to empty defaults plus the error flag. */
export function parseHostSettings(content: string): ParseHostSettingsResult {
  try {
    const json: unknown = JSON.parse(content);
    const data = hostSettingsSchema.parse(json);
    if (typeof json === 'object' && json !== null && UNPARSABLE_FILE_KEPT_AT_KEY in json) {
      return { success: false, data, error: new Error('An unparsable file was kept aside') };
    }
    return { success: true, data };
  } catch (error) {
    return { success: false, data: {}, error };
  }
}
