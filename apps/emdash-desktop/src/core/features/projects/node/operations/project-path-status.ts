import type { HostRef } from '@emdash/core/primitives/host/api';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { workspacePathIdentityKey } from '@core/features/workspaces/api/workspace-path-identity';
import {
  fileKeyForAbsolutePath,
  hostPathFromNative,
  nativePathFromHost,
} from '@core/primitives/desktop-runtime/api';
import type { ProjectPathStatus } from '@core/primitives/projects/api';
import type { FilesRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { fsErrorMessage } from '@core/services/runtime-broker/node/files';
import type { PickedFolderGit } from './picked-folder-git';

/** Git reports a physical path; a junction or symlink to the root isn't a subfolder. */
export async function isPickedRoot(files: FilesRuntimeClient, path: string, root: string) {
  const key = workspacePathIdentityKey(root);
  if (workspacePathIdentityKey(path) === key) return true;
  const real = await files.fs.realPath({ path: hostPathFromNative(path) });
  if (!real.success) throw new Error(fsErrorMessage(real.error));
  return workspacePathIdentityKey(nativePathFromHost(real.data.path)) === key;
}

export async function getProjectPathStatus(
  dependencies: { runtimes: Pick<RuntimeBroker, 'client'>; pickedFolderGit: PickedFolderGit },
  host: HostRef,
  path: string,
  includeTrackedFiles = false
): Promise<ProjectPathStatus> {
  try {
    const runtime = await dependencies.runtimes.client(host);
    if (!runtime.success) {
      return { isDirectory: false, isGitRepo: false, error: runtime.error };
    }

    const absolutePath = hostPathFromNative(path);
    const pathEntry = await runtime.data.files.fs.stat(fileKeyForAbsolutePath(absolutePath));
    if (!pathEntry.success) {
      if (pathEntry.error.type === 'not-found') {
        return { isDirectory: false, isGitRepo: false };
      }
      return {
        isDirectory: false,
        isGitRepo: false,
        error: { type: 'inspect-failed', path, message: fsErrorMessage(pathEntry.error) },
      };
    }
    if (pathEntry.data.type !== 'directory') {
      return { isDirectory: false, isGitRepo: false };
    }

    const inspection = await runtime.data.git.inspectPath({ path: absolutePath });
    if (!inspection.success) {
      return {
        isDirectory: true,
        isGitRepo: false,
        error: {
          type: 'inspect-failed',
          path: nativePathFromHost(inspection.error.path),
          message: inspection.error.message,
          ...(inspection.error.dubiousOwnership
            ? { dubiousOwnership: inspection.error.dubiousOwnership }
            : {}),
        },
      };
    }
    if (inspection.data.kind !== 'repository') return { isDirectory: true, isGitRepo: false };
    const root = nativePathFromHost(inspection.data.rootPath);
    if (await isPickedRoot(runtime.data.files, path, root)) {
      return { isDirectory: true, isGitRepo: true };
    }
    return {
      isDirectory: true,
      isGitRepo: true,
      enclosingRepository: {
        path: root,
        hasTrackedFiles: includeTrackedFiles
          ? await dependencies.pickedFolderGit(host, path, 'has-tracked-files').catch(() => null)
          : null,
      },
    };
  } catch (error) {
    return {
      isDirectory: false,
      isGitRepo: false,
      error: { type: 'inspect-failed', path, message: String(error) },
    };
  }
}
