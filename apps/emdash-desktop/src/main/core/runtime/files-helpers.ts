import {
  createPathProfile,
  createPathSemantics,
  parseNativeAbsolute,
  type HostAbsolutePath,
} from '@emdash/core/primitives/path/api';
import type { FsError } from '@emdash/core/runtimes/files/api';
import { err, ok, type Result } from '@emdash/shared';
import { resolveRelativePath } from '@core/primitives/desktop-runtime/api';
import {
  fileRelativePath,
  filesClientScope,
  parentFilePaths,
  type FilesClientScope,
} from '@core/services/runtime-broker/node/files';

type FilesRuntimeClient = FilesClientScope['client'];
type GetFilesRuntimeClient = () => Promise<FilesRuntimeClient>;

export async function ensureAbsoluteDir(
  getFilesRuntimeClient: GetFilesRuntimeClient,
  rootPath: string,
  absPath: string,
  options: { recursive?: boolean } = {}
): Promise<Result<void, FsError>> {
  const root = parseAbsolutePath(rootPath);
  if (!root.success) return root;
  const target = parseAbsolutePath(absPath);
  if (!target.success) return target;
  const profile = createPathProfile({ style: root.data.root.kind === 'posix' ? 'posix' : 'win32' });
  if (!createPathSemantics(profile).contains(root.data, target.data)) {
    return err(expectedContainedPath(rootPath, absPath));
  }

  const recursive = options.recursive ?? true;
  const client = await getFilesRuntimeClient();
  const volumeRoot: HostAbsolutePath = { root: root.data.root, segments: [] };
  const rootReady = await ensureDirectory(filesClientScope(client, volumeRoot), root.data, {
    recursive,
  });
  if (!rootReady.success) return rootReady;

  return ensureDirectory(filesClientScope(client, root.data), target.data, { recursive });
}

async function ensureDirectory(
  files: FilesClientScope,
  targetPath: HostAbsolutePath,
  options: { recursive?: boolean }
): Promise<Result<void, FsError>> {
  const relative = fileRelativePath(files, targetPath);
  if (!relative) return ok<void>();
  const candidates = options.recursive ? parentFilePaths(relative) : [relative];
  for (const candidate of candidates) {
    const key = { path: resolveRelativePath(files.root, candidate) };
    const exists = await files.client.fs.exists(key);
    if (!exists.success) return exists;
    if (exists.data.exists) continue;
    const created = await files.client.fs.createDirectory(key);
    if (!created.success && created.error.type !== 'already-exists') return created;
  }
  return ok<void>();
}

function expectedAbsolutePath(input: string): FsError {
  return { type: 'invalid-path', path: input, message: `Expected absolute path: ${input}` };
}

function expectedContainedPath(rootPath: string, input: string): FsError {
  return {
    type: 'invalid-path',
    path: input,
    message: `Expected path inside ${rootPath}: ${input}`,
  };
}

function parseAbsolutePath(input: string): Result<HostAbsolutePath, FsError> {
  const parsed = parseNativeAbsolute(input);
  return parsed.success ? parsed : err(expectedAbsolutePath(input));
}
