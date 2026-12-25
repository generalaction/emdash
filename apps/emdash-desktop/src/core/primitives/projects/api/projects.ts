import type { GitDubiousOwnership } from '@emdash/core/primitives/git/api';
import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import type { RuntimeResolveError } from '@emdash/core/primitives/runtime-resolution/api';
import type { Result } from '@emdash/shared';
import z from 'zod';
import type { StoredIntegrationAccounts } from '@core/primitives/project-settings/api/project-settings';

export function projectHostRef(
  host: { type: 'local' } | { type: 'ssh'; connectionId: string }
): HostRef {
  return host.type === 'ssh' ? hostRef('remote', host.connectionId) : LOCAL_HOST_REF;
}

export type ProjectPathInspectFailure = {
  type: 'inspect-failed';
  path: string;
  message: string;
  /** Git refused the repository for its ownership; trusting it may resolve the failure. */
  dubiousOwnership?: GitDubiousOwnership;
};

export type ProjectPathStatus = {
  isDirectory: boolean;
  isGitRepo: boolean;
  /** Only for a pick below the checkout root. The tracked-file check is scoped to the pick. */
  enclosingRepository?: {
    path: string;
    /** Null when the optional index probe was skipped or could not answer. */
    hasTrackedFiles: boolean | null;
    project?: Pick<Project, 'id' | 'name'>;
  };
  error?: ProjectPathInspectFailure | RuntimeResolveError;
};

export const localProjectSchema = z.object({
  type: z.literal('local'),
  id: z.string(),
  name: z.string(),
  path: z.string(),
  /**
   * The branch detected at creation — immutable creation provenance only
   * (spec: github-git-settings §3). Never feeds resolution; null when the
   * project was created without a repository.
   */
  baseRef: z.string().nullable(),
  repositoryWorkspaceId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const sshProjectSchema = z.object({
  type: z.literal('ssh'),
  id: z.string(),
  name: z.string(),
  path: z.string(),
  /** Creation provenance only; see `localProjectSchema.baseRef`. */
  baseRef: z.string().nullable(),
  connectionId: z.string(),
  repositoryWorkspaceId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const projectSchema = z.discriminatedUnion('type', [localProjectSchema, sshProjectSchema]);

export type LocalProject = z.infer<typeof localProjectSchema>;
export type SshProject = z.infer<typeof sshProjectSchema>;
export type Project = z.infer<typeof projectSchema>;

export type CreateLocalProjectParams = {
  type: 'local';
  id?: string;
  path: string;
  name: string;
  initGitRepository?: boolean;
  initialIntegrationAccounts?: StoredIntegrationAccounts;
};

export type CreateSshProjectParams = {
  type: 'ssh';
  id?: string;
  name: string;
  path: string;
  connectionId: string;
  initGitRepository?: boolean;
  initialIntegrationAccounts?: StoredIntegrationAccounts;
};

export type CreateProjectParams = CreateLocalProjectParams | CreateSshProjectParams;

export type CreateProjectError =
  | { type: 'registration-failed'; path: string; message: string }
  | { type: 'invalid-directory'; path: string; message: string }
  | { type: 'not-repository'; path: string }
  | { type: 'inspect-failed'; path: string; message: string }
  | { type: 'init-failed'; path: string; message: string }
  | { type: 'open-repository-failed'; path: string; message: string }
  | RuntimeResolveError;

export type CreateProjectResult = Result<Project, CreateProjectError>;

export type InitializeRepositoryError =
  | CreateProjectError
  | { type: 'project-not-found'; projectId: string; message: string };

export type InitializeRepositoryResult = Result<Project, InitializeRepositoryError>;

export type InspectLocalProjectPathParams = {
  type: 'local';
  path: string;
};

export type InspectSshProjectPathParams = {
  type: 'ssh';
  path: string;
  connectionId: string;
};

export type InspectProjectPathParams = (
  | InspectLocalProjectPathParams
  | InspectSshProjectPathParams
) & {
  /** Only the picker needs this to suggest which folder to open. */
  includeTrackedFiles?: boolean;
};

export type ProjectPathInspection = ProjectPathStatus & {
  existingProject?: Project;
};

export type ProjectPlacementError =
  | RuntimeResolveError
  | { type: 'host-home-unavailable'; message: string }
  | { type: 'invalid-host-path'; path: string; message: string }
  | { type: 'filesystem-unavailable'; path: string; message: string };

export type ResolveRepositoryDestinationParams = {
  host: HostRef;
  name: string;
  chosenDir?: string;
};

export type UpdateProjectSettingsError =
  | { type: 'project-not-found' }
  | { type: 'invalid-settings' }
  | { type: 'invalid-worktree-directory' }
  | { type: 'write-config-failed'; message: string }
  | { type: 'error' };

export type ProjectRemoteState = {
  hasRemote: boolean;
  selectedRemoteUrl: string | null;
};
