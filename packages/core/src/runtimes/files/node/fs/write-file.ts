import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { err, ok, type Result } from '@emdash/shared';
import type { PortableRelativePath } from '#primitives/path/api';
import type { FsError, WritePrecondition } from '#runtimes/files/api';
import { toFsError } from '#runtimes/files/node/api/errors';
import type { RootResource } from '#runtimes/files/node/root/root-resource';
import { strongEtagForHandle } from './metadata';

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export async function writeFileContent(
  root: RootResource,
  entryPath: PortableRelativePath,
  bytes: Uint8Array,
  precondition: WritePrecondition,
  options: { keepByteOrderMark?: boolean } = {}
): Promise<Result<void, FsError>> {
  const target = await root.paths.resolveFollowed(entryPath);
  if (!target.success) return target;

  return root.runFileMutation(target.data.realPath, async () => {
    try {
      const handle = await open(target.data.realPath, constants.O_RDWR | constants.O_NONBLOCK);
      try {
        const metadata = await handle.stat();
        if (metadata.isDirectory()) return err({ type: 'is-a-directory', path: target.data.path });
        if (!metadata.isFile()) return err(notRegularFile(target.data.path));

        if (precondition.kind === 'etag') {
          const actual = await strongEtagForHandle(handle, metadata.size);
          if (actual !== precondition.etag) {
            return err({
              type: 'etag-mismatch',
              path: target.data.path,
              expected: precondition.etag,
              actual,
            });
          }
        }

        const keepMark =
          options.keepByteOrderMark &&
          !UTF8_BOM.equals(bytes.subarray(0, UTF8_BOM.length)) &&
          (await hasByteOrderMark(handle));
        await handle.truncate(0);
        await handle.writeFile(keepMark ? Buffer.concat([UTF8_BOM, bytes]) : bytes);
      } finally {
        await handle.close();
      }
      root.publishKnownChanges([{ kind: 'update', path: target.data.path }]);
      return ok<void>();
    } catch (error) {
      return err(toFsError(error, target.data.path));
    }
  });
}

async function hasByteOrderMark(handle: FileHandle): Promise<boolean> {
  const start = Buffer.alloc(UTF8_BOM.length);
  await handle.read(start, 0, start.length, 0);
  return start.equals(UTF8_BOM);
}

function notRegularFile(path: PortableRelativePath): FsError {
  return { type: 'invalid-path', path, message: 'Path is not a regular file' };
}
