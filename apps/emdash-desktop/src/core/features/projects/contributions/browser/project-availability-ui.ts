import { PROJECT_LIVE_ACCESS_REQUIRED_MESSAGE } from '@core/features/projects/api/attachments';
import { ProjectAvailabilityBoundary } from './project-availability-boundary';
import {
  getProjectLiveActionDisabledReason,
  ProjectLiveActionGuard,
} from './project-live-action-guard';

export const projectAvailabilityUiContribution = {
  Boundary: ProjectAvailabilityBoundary,
  LiveActionGuard: ProjectLiveActionGuard,
  defaultLiveActionDisabledReason: PROJECT_LIVE_ACCESS_REQUIRED_MESSAGE,
  getLiveActionDisabledReason: getProjectLiveActionDisabledReason,
} as const;
