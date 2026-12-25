import { describe, expect, it } from 'vitest';
import { provisionWorkspaceErrorToWorkspaceError } from '@core/features/workspaces/node/wire-controller';

describe('provisionWorkspaceErrorToWorkspaceError', () => {
  it('maps missing workspace errors to workspace runtime errors', () => {
    expect(provisionWorkspaceErrorToWorkspaceError({ type: 'missing-workspace' })).toEqual({
      type: 'missing-workspace',
      message: 'Workspace row is missing',
    });
  });

  it('keeps the setup failure message', () => {
    expect(
      provisionWorkspaceErrorToWorkspaceError({
        type: 'setup-failed',
        stepKind: 'git-clone',
        stepErrorType: 'clone-destination-exists',
        message: 'Destination already exists',
      })
    ).toEqual({
      type: 'setup-failed',
      message: 'Destination already exists',
    });
  });

  it('maps cancelled provisioning without setup failure context', () => {
    expect(
      provisionWorkspaceErrorToWorkspaceError({
        type: 'cancelled',
        message: 'Workspace operation was preempted by teardown',
      })
    ).toEqual({
      type: 'cancelled',
      message: 'Workspace operation was preempted by teardown',
    });
  });
});
