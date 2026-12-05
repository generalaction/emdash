import type { EmdashConfig } from '@emdash/core/primitives/emdash-config/api';
import type { Result } from '@emdash/shared';
import z from 'zod';
import { normalizeBranchPrefix } from '@core/primitives/tasks/api';

export const defaultBranchSettingSchema = z.union([
  z.string(),
  z.object({ name: z.string(), remote: z.literal(true) }),
]);

export type DefaultBranchSetting = z.infer<typeof defaultBranchSettingSchema>;

export type ShareableProjectSettings = EmdashConfig;

/**
 * Per-project git credential behavior (spec: github-git-settings §4). Absence
 * means the default, `effective-account`.
 *
 * - `effective-account`: agent/terminal sessions and emdash's own git
 *   operations authenticate as the effective account where one resolves.
 * - `system`: both use the machine's native git credentials.
 * - `none`: sessions get no credential helpers; emdash's own operations still
 *   authenticate as the effective account.
 *
 * The stored name predates operations following the setting.
 */
export const agentGitCredentialsSettingSchema = z.enum(['effective-account', 'system', 'none']);

export type AgentGitCredentialsSetting = z.infer<typeof agentGitCredentialsSettingSchema>;

export const DEFAULT_AGENT_GIT_CREDENTIALS: AgentGitCredentialsSetting = 'effective-account';

// --- Stored model (spec: github-git-settings §10) -------------------------
// The persisted per-project base settings after lazy migration. Apart from
// named migration markers, only explicit user choices are stored; absence of
// a setting always means "infer". Resolver-facing types live in
// ./effective-settings.

export const storedDefaultBranchSchema = z.object({
  /** Remote the branch lives on; `null` means a local branch. */
  remote: z.string().nullable(),
  branch: z.string(),
});

export const storedIntegrationAccountSchema = z.union([
  z.object({ kind: z.literal('account'), accountId: z.string().trim().min(1) }),
  z.object({ kind: z.literal('none') }),
]);

export type StoredIntegrationAccount = z.infer<typeof storedIntegrationAccountSchema>;

/** Explicit per-integration account choices keyed by provider id. */
export const storedIntegrationAccountsSchema = z.record(z.string(), storedIntegrationAccountSchema);

export type StoredIntegrationAccounts = z.infer<typeof storedIntegrationAccountsSchema>;

/**
 * Per-integration issue filters keyed by provider id, in that provider's query
 * language (JQL for Jira). Narrows the account's own filter for this project.
 */
export const storedIssueFiltersSchema = z.record(z.string(), z.string().trim().min(1));

export type StoredIssueFilters = z.infer<typeof storedIssueFiltersSchema>;

export const storedBaseProjectSettingsSchema = z.object({
  /** Renamed from the legacy `worktreeDirectory` key. */
  worktreeRoot: z.string().trim().optional(),
  defaultBranch: storedDefaultBranchSchema.optional(),
  baseRemote: z.string().optional(),
  pushRemote: z.string().optional(),
  integrationAccounts: storedIntegrationAccountsSchema.optional(),
  issueFilters: storedIssueFiltersSchema.optional(),
  agentGitCredentials: agentGitCredentialsSettingSchema.optional(),
  /**
   * Overrides the app-wide branch prefix; an empty string means no prefix.
   * Normalized on read too, like the app-wide prefix, so a value stored before
   * write normalization or edited by hand is a valid ref segment.
   */
  branchPrefix: z.string().transform(normalizeBranchPrefix).optional(),
  tmux: z.boolean().optional(),
  /** Lazy-migration marker; not a user setting. */
  tmuxDefaultMigrated: z.literal(true).optional(),
});

export type StoredBaseProjectSettings = z.infer<typeof storedBaseProjectSettingsSchema>;

export type ProjectSettingsLoadError =
  | { type: 'not_found'; entity: 'workspace'; workspaceId: string }
  | { type: 'fs_error'; message: string };

export type WorkspaceLifecycleSettings = Pick<EmdashConfig, 'scripts' | 'shellSetup'>;

export type ProjectSettingsLoadResult = Result<
  WorkspaceLifecycleSettings,
  ProjectSettingsLoadError
>;

export type ProjectSettingsWriteTarget =
  | { type: 'project' }
  | { type: 'task'; taskId: string }
  | { type: 'workspace'; workspaceId: string };

export type ProjectSettingsWriteTargetOption = ProjectSettingsWriteTarget & {
  label: string;
  path: string;
  configPath: string;
  /** Registry workspace represented by this working-directory target, when known. */
  sourceWorkspaceId?: string;
};

// shellSetup is deliberately absent: the per-project DB field was retired in favor
// of per-host defaults (host-settings runtime) overridden by workspace .emdash.json.
export type ShareableProjectSettingsWriteField =
  | 'preservePatterns'
  | 'scripts.prepare'
  | 'scripts.setup'
  | 'scripts.run'
  | 'scripts.teardown';

export const SHAREABLE_PROJECT_SETTINGS_WRITE_FIELDS = [
  'preservePatterns',
  'scripts.prepare',
  'scripts.setup',
  'scripts.run',
  'scripts.teardown',
] as const satisfies ShareableProjectSettingsWriteField[];

export type WriteProjectConfigRequest = {
  target: ProjectSettingsWriteTarget;
  fields: ShareableProjectSettingsWriteField[];
};

export type ProjectConfigMigrationProvider = 'conductor' | 'superset' | 'paseo' | 'codex';

export type ProjectConfigMigration = {
  provider: ProjectConfigMigrationProvider;
  label: string;
  files: string[];
  fields: ShareableProjectSettingsWriteField[];
  unsupportedFields: string[];
};

export type ProjectConfigMigrationDestination = 'local' | 'shared';

export type MigrateProjectConfigRequest = {
  provider: ProjectConfigMigrationProvider;
  destination: ProjectConfigMigrationDestination;
};
