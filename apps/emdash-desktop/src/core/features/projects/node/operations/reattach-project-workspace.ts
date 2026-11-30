import type { CreateWorkspaceError } from '@emdash/core/runtimes/workspace-registry/api';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { err, ok, type Result } from '@emdash/shared';
import { log } from '@emdash/shared/logger';
import { WireError } from '@emdash/wire/rpc';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import {
  createWorkspaceRegistry,
  workspaceRegistryTable as workspaces,
  type WorkspaceClaimError,
} from '@core/features/workspaces/api/node/registry';
import {
  translateWorkspaceIdentity,
  type WorkspaceIdentityTranslationError,
} from '@core/features/workspaces/api/node/translate-workspace-identity';
import { workspaceHostStorage } from '@core/features/workspaces/api/node/workspace-identity-service';
import { hostWorkspacePathIdentityKey } from '@core/features/workspaces/api/workspace-path-identity';
import { fileKeyForAbsolutePath, hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import {
  projectHostRef,
  type ReattachProjectWorkspaceError,
  type ReattachProjectWorkspaceResult,
} from '@core/primitives/projects/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { projects } from '@core/services/app-db/node/schema';
import { fsErrorMessage } from '@core/services/runtime-broker/node/files';
import { getProjectById, getProjectByPath } from './getProjects';

export type ReattachProjectWorkspaceDependencies = {
  db: AppDb;
  runtimes: Pick<RuntimeBroker, 'client'>;
  projects: Pick<ProjectAttachmentManager, 'invalidate'>;
};

/**
 * Recreates or rebinds a project's repository workspace record in the host workspace
 * registry after the app database and workspace registry have drifted apart.
 */
export async function reattachProjectWorkspace(
  dependencies: ReattachProjectWorkspaceDependencies,
  projectId: string
): Promise<ReattachProjectWorkspaceResult> {
  const existingProject = await getProjectById(dependencies.db, projectId);
  if (!existingProject) {
    return err({
      type: 'project-not-found',
      projectId,
      message: `Project ${projectId} not found`,
    });
  }

  const workspaceId = existingProject.repositoryWorkspaceId;
  if (!workspaceId) {
    return err({
      type: 'reattach-failed',
      message: 'This project has no stored workspace identity.',
    });
  }
  const targetPath = existingProject.path;
  const host = projectHostRef(existingProject);
  const runtime = await dependencies.runtimes.client(host);
  if (!runtime.success) return err(runtime.error);

  const fileKey = fileKeyForAbsolutePath(hostPathFromNative(targetPath));
  const pathEntry = await runtime.data.files.fs.stat(fileKey);
  if (!pathEntry.success && pathEntry.error.type !== 'not-found') {
    return err({
      type: 'inspect-failed',
      path: targetPath,
      message: fsErrorMessage(pathEntry.error),
    });
  }
  if (!pathEntry.success || pathEntry.data.type !== 'directory') {
    return err({
      type: 'path-not-found',
      path: targetPath,
      message: `Folder not found: ${targetPath}`,
    });
  }

  const storage = workspaceHostStorage(host);

  // Validate every app-database conflict before registering anything on the
  // Host: restoration binds the requested ID to the Host-canonical path
  // immutably, so registering first and rejecting afterwards would strand
  // this project's workspace ID at a folder it does not own. Path identity
  // is canonical (workspacePathIdentityKey), matching the registry claim.
  const conflictingProject = await getProjectByPath(dependencies.db, host, targetPath);
  if (conflictingProject && conflictingProject.id !== projectId) {
    return err({
      type: 'reattach-failed',
      message: 'That folder is already attached to another project.',
    });
  }
  const pathOwner = createWorkspaceRegistry(dependencies.db).findLiveByPath(
    storage.location,
    storage.sshConnectionId,
    targetPath,
    undefined,
    workspaceId
  );
  const ownRow = dependencies.db
    .select({ deletionTombstone: workspaces.deletionTombstone })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1)
    .get();
  if (pathOwner?.deletionTombstone || ownRow?.deletionTombstone) {
    return err({
      type: 'reattach-failed',
      message: 'This workspace is pending deletion and cannot be re-attached.',
    });
  }
  if (pathOwner) {
    return err({
      type: 'reattach-failed',
      message: 'That folder conflicts with another workspace in the app database.',
    });
  }

  let registered: Awaited<ReturnType<typeof runtime.data.workspaceRegistry.restoreWorkspace>>;
  try {
    registered = await runtime.data.workspaceRegistry.restoreWorkspace({
      workspaceId,
      path: targetPath,
    });
  } catch (error: unknown) {
    if (error instanceof WireError && error.code === 'UNKNOWN_PROCEDURE') {
      return err({
        type: 'reattach-failed',
        message: 'Update the workspace server before re-attaching this project.',
      });
    }
    throw error;
  }
  if (!registered.success) {
    return err(mapCreateWorkspaceError(registered.error));
  }

  const binding = hostWorkspacePathIdentityKey(host, targetPath);
  if (hostWorkspacePathIdentityKey(host, registered.data.path) !== binding) {
    return err({
      type: 'reattach-failed',
      message: 'The stored workspace folder now resolves to a different path.',
    });
  }
  const currentProject = await getProjectById(dependencies.db, projectId);
  if (!currentProject) {
    return err({ type: 'project-not-found', projectId, message: `Project ${projectId} not found` });
  }
  if (
    currentProject.repositoryWorkspaceId !== workspaceId ||
    hostWorkspacePathIdentityKey(projectHostRef(currentProject), currentProject.path) !== binding
  ) {
    return err({
      type: 'reattach-failed',
      message: 'The project workspace changed during recovery. Reopen Project Settings and retry.',
    });
  }

  const claim = {
    host: { location: storage.location, sshConnectionId: storage.sshConnectionId },
    record: registered.data,
  } as const;

  let claimed: ReturnType<typeof persistReattachedWorkspace>;
  try {
    claimed = persistReattachedWorkspace(dependencies.db, {
      existingWorkspaceId: workspaceId,
      existingPath: existingProject.path,
      claim,
    });
  } catch (error: unknown) {
    log.warn('reattachProjectWorkspace: failed to persist the re-attached workspace', {
      projectId,
      error: String(error),
    });
    return err({
      type: 'reattach-failed',
      message: 'Could not update the workspace record.',
    });
  }
  if (!claimed.success) {
    return err({
      type: 'reattach-failed',
      message: describeClaimError(claimed.error),
    });
  }

  await dependencies.db
    .update(projects)
    .set({ updatedAt: sql`CURRENT_TIMESTAMP` })
    .where(and(eq(projects.id, projectId), isNull(projects.deletedAt)));

  const project = await getProjectById(dependencies.db, projectId);
  if (!project) {
    return err({
      type: 'project-not-found',
      projectId,
      message: `Project ${projectId} not found after re-attaching its workspace`,
    });
  }

  appDbPokes.projects.poke({ projectId });
  appDbPokes.workspaces.poke({ projectId });
  await dependencies.projects.invalidate(projectId, 'relink').catch((error: unknown) => {
    log.warn('reattachProjectWorkspace: failed to invalidate the previous attachment', {
      projectId,
      error: String(error),
    });
  });

  return ok(project);
}

function persistReattachedWorkspace(
  db: AppDb,
  input: {
    existingWorkspaceId: string;
    existingPath: string;
    claim: Parameters<ReturnType<typeof createWorkspaceRegistry>['claim']>[0];
  }
): Result<unknown, WorkspaceClaimError | WorkspaceIdentityTranslationError> {
  if (input.claim.record.id === input.existingWorkspaceId) {
    return createWorkspaceRegistry(db).claim(input.claim);
  }

  return translateWorkspaceIdentity(db, input.existingWorkspaceId, input.claim, input.existingPath);
}

function mapCreateWorkspaceError(error: CreateWorkspaceError): ReattachProjectWorkspaceError {
  switch (error.type) {
    case 'path-not-found':
      return {
        type: 'path-not-found',
        path: error.path,
        message: `Folder not found: ${error.path}`,
      };
    case 'inspect-failed':
      return {
        type: 'inspect-failed',
        path: error.path,
        message: error.message,
      };
    case 'immutable-field-mismatch':
      return {
        type: 'reattach-failed',
        message: error.message,
      };
  }
}

function describeClaimError(
  error: WorkspaceClaimError | WorkspaceIdentityTranslationError
): string {
  switch (error.type) {
    case 'workspace-binding-conflict':
      return 'That folder is already attached to another project.';
    case 'workspace-identity-conflict':
      return 'That folder conflicts with another workspace in the app database.';
    case 'workspace-tombstoned':
      return 'This workspace is pending deletion and cannot be re-attached.';
    default:
      return `Could not update the workspace record (${error.type}).`;
  }
}
