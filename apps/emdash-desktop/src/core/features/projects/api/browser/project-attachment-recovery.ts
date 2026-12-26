import { isRuntimeResolveError } from '@emdash/core/primitives/runtime-resolution/api';
import type { ProjectAttachmentError } from '@core/features/projects/api/attachments';
import { runtimeRecoveryDisposition } from '@core/services/hosts/api/availability';

export type ProjectIssueRecovery = 'automatic' | 'manual' | 'blocked' | 'dispose-context';

export function projectAttachmentIssueRecovery(
  issue: ProjectAttachmentError
): ProjectIssueRecovery {
  if (isRuntimeResolveError(issue)) {
    const disposition = runtimeRecoveryDisposition(issue);
    return disposition === 'eligible' ? 'automatic' : disposition;
  }
  switch (issue.type) {
    case 'attachment-unavailable':
      return 'automatic';
    case 'repository-missing':
    case 'repository-unavailable':
    case 'unexpected':
      return 'manual';
    case 'project-missing':
      return 'dispose-context';
  }
}
