import { isRuntimeResolveError } from '@emdash/core/services/runtime-broker/api';
import type { Result } from '@emdash/shared';
import { type Contract, type ContractImpl } from '@emdash/wire/rpc';
import type {
  workspacesWireContract,
  WorkspaceError,
  WorkspaceProvisionResult,
  WorkspaceSliceError,
} from '@core/features/workspaces/api';
import type { ProvisionWorkspaceError } from '@core/primitives/tasks/api';
import type { WorkspaceMutationOperations } from './workspace-mutation-service';

type ContractDefinitionsOf<TContract> = TContract extends Contract<infer Defs> ? Defs : never;
type WorkspacesWireImpl = ContractImpl<ContractDefinitionsOf<typeof workspacesWireContract>>;

export type WorkspacesWireTaskProvisioner = (
  taskId: string,
  signal?: AbortSignal
) => Promise<Result<WorkspaceProvisionResult, WorkspaceSliceError>>;

export type CreateWorkspacesWireControllerOptions = {
  mutations: WorkspaceMutationOperations;
  provisionTask: WorkspacesWireTaskProvisioner;
  reprovisionWorkspace(
    workspaceId: string,
    options?: { removeFirst?: boolean }
  ): Promise<Result<Record<string, never>, { type: string; message: string }>>;
};

export type WorkspacesWireController = {
  impl: WorkspacesWireImpl;
  dispose(): Promise<void>;
};

export function createWorkspacesWireController(
  options: CreateWorkspacesWireControllerOptions
): WorkspacesWireController {
  return {
    impl: {
      provision: {
        run: (input, ctx) => options.provisionTask(input.taskId, ctx.signal),
        toError: unknownToWorkspaceError,
      },
      reprovision: (input) => options.reprovisionWorkspace(input.workspaceId),
      removeAndReprovision: (input) =>
        options.reprovisionWorkspace(input.workspaceId, { removeFirst: true }),
      cleanArtifacts: (input) => options.mutations.cleanArtifacts(input),
    },
    async dispose() {},
  };
}

function workspaceError(type: string, message: string): WorkspaceError {
  return { type, message };
}

function unknownToWorkspaceError(error: unknown): WorkspaceSliceError {
  if (isRuntimeResolveError(error)) return error;
  if (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { type?: unknown }).type === 'string' &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    return error as WorkspaceError;
  }
  return workspaceError(
    'workspace-wire-error',
    error instanceof Error ? error.message : String(error)
  );
}

export function provisionWorkspaceErrorToWorkspaceError(
  error: ProvisionWorkspaceError
): WorkspaceSliceError {
  switch (error.type) {
    case 'missing-workspace':
      return workspaceError('missing-workspace', 'Workspace row is missing');
    case 'project-missing':
      return workspaceError('project-missing', 'Project was not found');
    case 'project-unavailable':
      return workspaceError('project-unavailable', error.message);
    case 'cancelled':
      return workspaceError('cancelled', error.message ?? 'Workspace setup was cancelled');
    case 'setup-failed':
      return workspaceError(
        'setup-failed',
        error.message ?? `Workspace setup failed during ${error.stepKind}`
      );
    case 'host-unavailable':
    case 'not-configured':
    case 'host-identity-lost':
      return error;
  }
}
