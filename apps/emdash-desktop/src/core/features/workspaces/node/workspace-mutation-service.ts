import { err, type Result } from '@emdash/shared';
import { PROJECT_LIVE_ACCESS_REQUIRED_MESSAGE } from '@core/features/projects/api/attachments';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import { cleanWorkspaceArtifactsThroughRegistry } from '@core/features/workspaces/api/node/operations/workspace-artifacts';
import type { MutationAck, MutationError } from '@core/primitives/wire/api/mutations';

export interface WorkspaceMutationOperations {
  cleanArtifacts(input: {
    projectId: string;
    workspaceId: string;
  }): Promise<Result<MutationAck, MutationError>>;
}

export interface WorkspaceMutationServiceDependencies {
  projects: Pick<ProjectAttachmentManager, 'requireAttached'>;
}

export class WorkspaceMutationService implements WorkspaceMutationOperations {
  constructor(private readonly dependencies: WorkspaceMutationServiceDependencies) {}

  async cleanArtifacts(input: {
    projectId: string;
    workspaceId: string;
  }): Promise<Result<MutationAck, MutationError>> {
    const attached = this.dependencies.projects.requireAttached(input.projectId);
    if (!attached.success) return err(attachmentMutationError(attached.error.type));
    return cleanWorkspaceArtifactsThroughRegistry(
      attached.data.workspaceRegistry,
      input.workspaceId
    );
  }
}

function attachmentMutationError(type: string): {
  type: 'project-missing' | 'project-unavailable';
  message: string;
} {
  return type === 'project-missing'
    ? { type: 'project-missing', message: 'Project was not found.' }
    : { type: 'project-unavailable', message: PROJECT_LIVE_ACCESS_REQUIRED_MESSAGE };
}
