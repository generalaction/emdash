import { containsAbsolute, encodeResourceUri } from '@emdash/core/primitives/path/api';
import { getFilesClient } from '@core/features/files/api/browser/client';
import { readImageFile } from '@core/features/files/api/browser/file-content';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';

/**
 * Reads files that document content refers to (a preview's stylesheets, scripts and images).
 * After symlinks are followed such a file must still be inside the workspace: its real path is
 * compared with the workspace root's real path, and the read uses that same real path. A file that
 * is unreadable or outside reads as null. Files the user opens themselves (the file tree, editor
 * tabs) do not go through this reader.
 */
export function createWorkspaceResourceReader(
  workspacePath: string,
  sshConnectionId: string | undefined
) {
  const realPathOf = async (nativePath: string) => {
    const client = await getFilesClient();
    const result = await client.fs.realPath({
      uri: encodeResourceUri(hostFileRefFromNativePath(nativePath, sshConnectionId)),
    });
    return result.success ? result.data.path : null;
  };
  let realRoot: ReturnType<typeof realPathOf> | undefined;
  const containedRef = async (filePath: string) => {
    realRoot ??= realPathOf(workspacePath);
    const [root, target] = await Promise.all([realRoot, realPathOf(filePath)]);
    if (!root || !target || !containsAbsolute(root, target)) return null;
    return { ...hostFileRefFromNativePath(workspacePath, sshConnectionId), path: target };
  };

  return {
    async readText(filePath: string): Promise<string | null> {
      const ref = await containedRef(filePath);
      if (!ref) return null;
      const result = await (await getFilesClient()).fs.readText({ uri: encodeResourceUri(ref) });
      return result.success ? result.data.content : null;
    },
    async readImage(filePath: string): Promise<string | null> {
      const ref = await containedRef(filePath);
      if (!ref) return null;
      const result = await readImageFile(ref);
      return result.success && !result.data.truncated ? result.data.dataUrl : null;
    },
  };
}
