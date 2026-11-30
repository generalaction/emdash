import { createPathSemantics, encodeResourceUri } from '@emdash/core/primitives/path/api';
import { getFilesClient } from '@core/features/files/api/browser/client';
import { readImageFile } from '@core/features/files/api/browser/file-content';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';

// Both sides are real paths from the same host, so they are compared code point for code point:
// folding case or Unicode forms would equate directories that differ on disk.
const exactPaths = createPathSemantics({
  caseSensitivity: 'sensitive',
  unicodeNormalization: 'preserve',
});

// Image types by extension, used when the real target's name gives none (`logo.png -> blob`).
const IMAGE_TYPES = new Map([
  ['avif', 'image/avif'],
  ['gif', 'image/gif'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['png', 'image/png'],
  ['svg', 'image/svg+xml'],
  ['webp', 'image/webp'],
]);

/**
 * Reads files that document content refers to (a preview's stylesheets, scripts and images).
 * After symlinks are followed such a file must still be inside the workspace: its real path is
 * compared with the workspace root's real path, and the read uses that same real path. A file that
 * is unreadable or outside, or a path that cannot be read at all, reads as null. Files the user
 * opens themselves (the file tree, editor tabs) do not go through this reader.
 */
export function createWorkspaceResourceReader(
  workspacePath: string,
  sshConnectionId: string | undefined
) {
  const realRefOf = async (nativePath: string) => {
    const ref = hostFileRefFromNativePath(nativePath, sshConnectionId);
    const result = await (await getFilesClient()).fs.realPath({ uri: encodeResourceUri(ref) });
    return result.success ? { ...ref, path: result.data.path } : null;
  };
  // A failed lookup is not kept, so a transient failure does not outlast the next read.
  let rootRef: ReturnType<typeof realRefOf> | undefined;
  const realRoot = () => {
    if (!rootRef) {
      const pending = realRefOf(workspacePath).catch(() => null);
      rootRef = pending;
      void pending.then((root) => {
        if (!root && rootRef === pending) rootRef = undefined;
      });
    }
    return rootRef;
  };
  const containedRef = async (filePath: string) => {
    const [root, target] = await Promise.all([realRoot(), realRefOf(filePath)]);
    return root && target && exactPaths.contains(root.path, target.path) ? target : null;
  };
  const orNull = async <T>(read: () => Promise<T | null>): Promise<T | null> => {
    try {
      return await read();
    } catch {
      return null;
    }
  };

  return {
    readText: (filePath: string) =>
      orNull(async () => {
        const ref = await containedRef(filePath);
        if (!ref) return null;
        const result = await (await getFilesClient()).fs.readText({ uri: encodeResourceUri(ref) });
        return result.success ? result.data.content : null;
      }),
    readImage: (filePath: string) =>
      orNull(async () => {
        const ref = await containedRef(filePath);
        if (!ref) return null;
        const result = await readImageFile(ref);
        if (!result.success || result.data.truncated) return null;
        const named = IMAGE_TYPES.get(filePath.split('.').pop()?.toLowerCase() ?? '');
        return result.data.mimeType === 'application/octet-stream' && named
          ? result.data.dataUrl.replace(/^data:[^;,]*/u, `data:${named}`)
          : result.data.dataUrl;
      }),
  };
}
