import type { HostRef } from '@emdash/core/primitives/host/api';

export type SourceControlWorkspaceIdentity = Readonly<{
  workspaceId: string;
  host: HostRef;
  path: string;
  projectId: string;
}>;

export type SourceControlWorkspaceIdentityResolver = Readonly<{
  resolve(workspaceId: string): Promise<SourceControlWorkspaceIdentity | null>;
  resolveProject(projectId: string): Promise<SourceControlWorkspaceIdentity | null>;
}>;
