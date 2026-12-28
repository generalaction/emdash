import { absoluteDirname, containsAbsolute } from '@emdash/core/primitives/path/api';
import {
  absoluteRuntimePath,
  hostPathFromNative,
  nativePathFromHost,
} from '@core/primitives/desktop-runtime/api';

export interface WorkspaceResourcePathArgs {
  /** Absolute workspace root. Resolution fails closed when this is missing. */
  workspacePath: string | undefined;
  /** Absolute path of the document that references the resource. */
  containingFilePath: string;
  /** The raw resource reference (src/href/url) from the document. */
  resourcePath: string;
}

/**
 * Resolves a document's reference to an absolute path inside the workspace, or null when it is
 * external, empty or outside. A reference is a URL: its scheme, query and fragment are read before
 * percent-decoding, so an encoded `#`, `?` or edge space is part of the file name. The host and
 * containment checks run on the decoded path, so encoding cannot hide `//` or `..`.
 */
export function resolveWorkspaceResourcePath(args: WorkspaceResourcePathArgs): string | null {
  const { workspacePath, containingFilePath, resourcePath } = args;
  const rawPath = resourcePath.trim().split('#')[0]?.split('?')[0] ?? '';
  if (!rawPath) return null;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(rawPath)) return null;
  const path = decodePercentEncoding(rawPath);
  if (/^[/\\]{2}/u.test(path)) return null;
  if (!workspacePath) return null;

  try {
    const root = hostPathFromNative(workspacePath);
    const containing = hostPathFromNative(containingFilePath);
    if (!containsAbsolute(root, containing)) return null;

    const base = /^[/\\]/u.test(path) ? root : absoluteDirname(containing);
    if (!base) return null;
    const relative = path.replace(/^[/\\]+/u, '');
    const resolved = absoluteRuntimePath(base, relative);
    if (!containsAbsolute(root, resolved)) return null;
    return nativePathFromHost(resolved);
  } catch {
    return null;
  }
}

/** Decodes each run of `%XX` escapes once. A stray `%` or invalid UTF-8 is part of the name. */
function decodePercentEncoding(path: string): string {
  return path.replace(/(?:%[0-9a-f]{2})+/giu, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });
}
