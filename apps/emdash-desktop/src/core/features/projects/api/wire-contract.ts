import {
  hostAbsolutePathSchema,
  portableRelativePathSchema,
} from '@emdash/core/primitives/path/api';
import { directoryListResultSchema, fsErrorSchema } from '@emdash/core/runtimes/files/api';
import {
  trustRepositoryErrorSchema,
  trustRepositoryResultSchema,
} from '@emdash/core/runtimes/git/api';
import { projectConfigStateSchema } from '@emdash/core/runtimes/workspace-registry/api';
import { runtimeResolveErrorSchema } from '@emdash/core/services/runtime-broker/api';
import type { Result } from '@emdash/shared';
import {
  defineContract,
  eventStream,
  fallible,
  liveJob,
  liveModel,
  liveState,
  procedure,
} from '@emdash/wire/rpc';
import z from 'zod';
import type {
  MigrateProjectConfigRequest,
  WriteProjectConfigRequest,
} from '@core/primitives/project-settings/api';
import { storedIntegrationAccountsSchema } from '@core/primitives/project-settings/api/project-settings';
import {
  projectSchema,
  type CreateProjectParams,
  type CreateProjectResult,
  type InitializeRepositoryResult,
  type InspectProjectPathParams,
  type Project,
  type ProjectPlacementError,
  type ProjectPathInspection,
  type ResolveRepositoryDestinationParams,
} from '@core/primitives/projects/api';
import { providerAccountRefSchema } from '@core/primitives/provider-accounts/api/provider-account-summary';
import { mutationAckSchema, mutationErrorSchema } from '@core/primitives/wire/api/mutations';
import { projectAttachmentStateSchema, type ProjectRecoveryRequestError } from './attachments';
import type {
  MigrateProjectConfigResult,
  ProjectSettingsDomainPatch,
  ProjectSettingsError,
  ProjectSettingsPage,
} from './project-settings-page';

export const projectCreationErrorSchema = z.object({
  type: z.string(),
  message: z.string(),
});

export const projectCreationProgressSchema = z.object({
  phase: z.enum(['cloning', 'registering']),
  percent: z.number().int().min(0).max(100).optional(),
  message: z.string().optional(),
});

export const projectCreationStateSchema = z.discriminatedUnion('phase', [
  z.object({
    phase: z.literal('cloning'),
    message: z.string().optional(),
  }),
  z.object({
    phase: z.literal('registering'),
    message: z.string().optional(),
  }),
  z.object({
    phase: z.literal('ready'),
    project: projectSchema,
  }),
  z.object({
    phase: z.literal('error'),
    message: z.string(),
    error: projectCreationErrorSchema.optional(),
  }),
]);

export const projectCreationKeySchema = z.object({
  projectId: z.string(),
});

export const projectHostParamsSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('local') }),
  z.object({ type: z.literal('ssh'), connectionId: z.string().min(1) }),
]);

export const createProjectFromRemoteInputSchema = z.object({
  projectId: z.string(),
  host: projectHostParamsSchema,
  mode: z.enum(['clone', 'create']),
  account: providerAccountRefSchema.optional(),
  initialIntegrationAccounts: storedIntegrationAccountsSchema.optional(),
  repositoryUrl: z.string().min(1),
  targetPath: z.string().min(1),
  name: z.string().min(1),
});

const projectIdInputSchema = z.object({
  projectId: z.string(),
});

export const trustProjectRepositoryInputSchema = z.object({
  host: projectHostParamsSchema,
  /** The directory whose inspection Git refused, as passed to `inspectProjectPath`. */
  path: z.string().min(1),
  /** The `safe.directory` value Git suggested and the user confirmed. */
  safeDirectory: z.string().min(1),
});

export const trustProjectRepositoryErrorSchema = z.union([
  trustRepositoryErrorSchema,
  z.object({ type: z.literal('invalid-path'), message: z.string() }),
  z.object({ type: z.literal('unsupported'), message: z.string() }),
  runtimeResolveErrorSchema,
]);

export type ProjectListData = {
  projects: Project[];
};

export const projectsDomain = 'projects' as const;

export const projectsWireContract = defineContract({
  createProject: procedure({
    input: z.custom<CreateProjectParams>(),
    output: z.custom<CreateProjectResult>(),
  }),
  inspectProjectPath: procedure({
    input: z.custom<InspectProjectPathParams>(),
    output: z.custom<ProjectPathInspection>(),
  }),
  /** Adds Git's `safe.directory` entry for one refused repository after user confirmation. */
  trustRepository: fallible({
    input: trustProjectRepositoryInputSchema,
    data: trustRepositoryResultSchema,
    error: trustProjectRepositoryErrorSchema,
  }),
  initializeRepository: procedure({
    input: projectIdInputSchema,
    output: z.custom<InitializeRepositoryResult>(),
  }),
  getHostHomeDir: procedure({
    input: projectHostParamsSchema,
    output: z.string(),
  }),
  getDefaultRepositoriesRoot: procedure({
    input: projectHostParamsSchema,
    output: z.custom<Result<string, ProjectPlacementError>>(),
  }),
  ensureDefaultRepositoriesRoot: procedure({
    input: projectHostParamsSchema,
    output: z.custom<Result<string, ProjectPlacementError>>(),
  }),
  createHostDirectory: fallible({
    input: z.object({
      host: projectHostParamsSchema,
      root: hostAbsolutePathSchema,
      path: portableRelativePathSchema,
    }),
    data: z.void(),
    error: fsErrorSchema,
  }),
  /** One-shot listing of a host directory for the folder picker; nothing is watched. */
  listHostDirectory: fallible({
    input: z.object({ host: projectHostParamsSchema, path: hostAbsolutePathSchema }),
    data: directoryListResultSchema,
    error: fsErrorSchema,
  }),
  resolveRepositoryDestination: procedure({
    input: z.custom<ResolveRepositoryDestinationParams>(),
    output: z.custom<Result<string, ProjectPlacementError>>(),
  }),
  // Deleting a project waits for its worktrees' host removals, so no call deadline.
  deleteProject: procedure({
    input: projectIdInputSchema,
    output: z.void(),
    callTimeoutMs: 0,
  }),
  getProjectSettingsPage: procedure({
    input: projectIdInputSchema,
    output: z.custom<Result<ProjectSettingsPage, ProjectSettingsError>>(),
  }),
  updateProjectSettings: procedure({
    input: z.object({
      projectId: z.string(),
      patch: z.custom<ProjectSettingsDomainPatch>(),
    }),
    output: z.custom<Result<ProjectSettingsPage, ProjectSettingsError>>(),
  }),
  shareProjectSettingsToConfig: procedure({
    input: z.object({
      projectId: z.string(),
      request: z.custom<WriteProjectConfigRequest>(),
    }),
    output: z.custom<Result<ProjectSettingsPage, ProjectSettingsError>>(),
  }),
  migrateProjectConfig: procedure({
    input: z.object({
      projectId: z.string(),
      request: z.custom<MigrateProjectConfigRequest>(),
    }),
    output: z.custom<Result<MigrateProjectConfigResult, ProjectSettingsError>>(),
  }),
  /** `digest` is the one shown with the commands; anything else on disk is refused. */
  approveTeamConfig: procedure({
    input: z.object({ projectId: z.string(), digest: z.string().min(1) }),
    output: z.custom<Result<void, ProjectSettingsError>>(),
  }),
  revokeTeamConfigApproval: procedure({
    input: projectIdInputSchema,
    output: z.custom<Result<void, ProjectSettingsError>>(),
  }),
  countProjectsUsingProviderAccount: procedure({
    input: z.object({ providerId: z.string(), accountId: z.string() }),
    output: z.number(),
  }),
  updateProjectConnection: procedure({
    input: z.object({ projectId: z.string(), connectionId: z.string() }),
    output: z.void(),
  }),
  renameProject: procedure({
    input: z.object({ projectId: z.string(), name: z.string().min(1) }),
    output: z.void(),
  }),
  recoverAttachment: procedure({
    input: projectIdInputSchema,
    output: z.custom<Result<void, ProjectRecoveryRequestError>>(),
  }),
  refreshPullRequestsRegistration: procedure({
    input: projectIdInputSchema,
    output: z.void(),
  }),
  events: eventStream({
    key: z.void(),
    event: z.object({ type: z.literal('settings-changed'), projectId: z.string() }),
  }),
  projectList: liveModel({
    key: z.void(),
    states: {
      list: liveState({ data: z.custom<ProjectListData>() }),
    },
  }),
  attachments: liveModel({
    key: projectIdInputSchema,
    states: {
      state: liveState({ data: projectAttachmentStateSchema }),
    },
  }),
  projectConfig: liveModel({
    key: projectIdInputSchema,
    states: {
      current: liveState({ data: projectConfigStateSchema }),
    },
  }),
  creation: liveModel({
    key: projectCreationKeySchema,
    states: {
      state: liveState({ data: projectCreationStateSchema }),
    },
  }),
  create: liveJob({
    input: createProjectFromRemoteInputSchema,
    progress: projectCreationProgressSchema,
    result: projectSchema,
    error: projectCreationErrorSchema,
  }),
  // Like `deleteProject`: waits for the worktrees' host removals.
  delete: fallible({
    input: projectIdInputSchema,
    data: mutationAckSchema,
    error: mutationErrorSchema,
    callTimeoutMs: 0,
  }),
});

export type ProjectCreationState = z.infer<typeof projectCreationStateSchema>;
export type ProjectCreationJobError = z.infer<typeof projectCreationErrorSchema>;
export type ProjectCreationProgress = z.infer<typeof projectCreationProgressSchema>;
export type CreateProjectFromRemoteInput = z.infer<typeof createProjectFromRemoteInputSchema>;
export type ProjectHostParams = z.infer<typeof projectHostParamsSchema>;
export type TrustProjectRepositoryError = z.output<typeof trustProjectRepositoryErrorSchema>;
export type ProjectsWireContract = typeof projectsWireContract;
