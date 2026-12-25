import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, open, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

/** The directory refuses a new entry, or refuses to replace this one, though the file is writable. */
const REPLACE_REFUSED = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY']);
const WINDOWS_TRANSIENT = new Set(['EACCES', 'EPERM', 'EBUSY']);
const SYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

/**
 * Creates `filePath` with all of `bytes`, or not at all. Fails with `EEXIST` rather than replace
 * an entry that is already there.
 */
export async function createFileWithContent(filePath: string, bytes: Uint8Array): Promise<void> {
  const temporaryPath = temporarySibling(filePath);
  try {
    await writeNewFile(temporaryPath, bytes);
    try {
      // Unlike a rename, a hard link never replaces an existing entry.
      await link(temporaryPath, filePath);
      return;
    } catch (error) {
      if (errorCode(error) === 'EEXIST') throw error;
      // No hard links here (exFAT, some network mounts); the code for that varies by platform.
    }
  } finally {
    await removeQuietly(temporaryPath);
  }
  await writeNewFile(filePath, bytes);
}

/**
 * Replaces the content of the regular file `filePath`, which the caller has opened for writing
 * and found to be `current`. A failed write leaves the old content.
 *
 * The new content is renamed into place from a temporary sibling with the same owner and mode.
 * Where that would detach a hard link or change the owner, or the directory does not allow it,
 * the file is written in place and its old content put back if that fails. A file that can only be
 * written, not read, has no old content to put back.
 *
 * With `ifUnchanged`, returns false without writing if the file is no longer `current`. With
 * `noFollow`, writing in place fails if the file has become a symbolic link.
 */
export async function replaceFileContent(
  filePath: string,
  current: Stats,
  bytes: Uint8Array,
  options: { ifUnchanged?: boolean; noFollow?: boolean } = {}
): Promise<boolean> {
  const expected = options.ifUnchanged ? current : null;
  const outcome =
    current.nlink > 1 ? 'refused' : await replaceByRename(filePath, current, bytes, expected);
  if (outcome !== 'refused') return outcome === 'done';
  return overwriteInPlace(filePath, bytes, expected, options.noFollow ? constants.O_NOFOLLOW : 0);
}

async function replaceByRename(
  filePath: string,
  current: Stats,
  bytes: Uint8Array,
  expected: Stats | null
): Promise<'done' | 'changed' | 'refused'> {
  const temporaryPath = temporarySibling(filePath);
  try {
    if (!(await writeReplacement(temporaryPath, current, bytes))) return 'refused';
    try {
      return await retryWindowsTransient(async () => {
        // Before every attempt: the program holding the file may have saved an edit meanwhile.
        if (expected && !(await isUnchanged(filePath, expected))) return 'changed';
        await rename(temporaryPath, filePath);
        return 'done';
      });
    } catch (error) {
      // For example a file that is itself a mount point, or another user's in a sticky directory.
      if (REPLACE_REFUSED.has(errorCode(error))) return 'refused';
      throw error;
    }
  } finally {
    await removeQuietly(temporaryPath);
  }
}

/** Returns false when the directory refuses the file or it cannot get the owner and mode of `like`. */
async function writeReplacement(
  temporaryPath: string,
  like: Stats,
  bytes: Uint8Array
): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(temporaryPath, 'wx', 0o600);
  } catch (error) {
    if (REPLACE_REFUSED.has(errorCode(error))) return false;
    throw error;
  }
  try {
    try {
      const created = await handle.stat();
      if (created.uid !== like.uid || created.gid !== like.gid) {
        await handle.chown(like.uid, like.gid);
      }
      await handle.chmod(like.mode & 0o7777);
    } catch {
      return false;
    }
    await handle.writeFile(bytes);
    await flush(handle);
    return true;
  } finally {
    await handle.close();
  }
}

async function overwriteInPlace(
  filePath: string,
  bytes: Uint8Array,
  expected: Stats | null,
  extraFlags: number
): Promise<boolean> {
  const flags = constants.O_NONBLOCK | extraFlags;
  let readable = true;
  const handle = await open(filePath, constants.O_RDWR | flags).catch((error: unknown) => {
    if (expected || !['EACCES', 'EPERM'].includes(errorCode(error))) throw error;
    readable = false;
    return open(filePath, constants.O_WRONLY | flags);
  });
  try {
    if (expected && !sameVersion(await handle.stat(), expected)) return false;
    const original = readable ? await handle.readFile() : null;
    try {
      await writeFromStart(handle, bytes);
      await flush(handle);
      // Only now give up the space of a longer old content, which putting it back would need.
      if ((await handle.stat()).size > bytes.byteLength) {
        await handle.truncate(bytes.byteLength);
        await flush(handle);
      }
    } catch (error) {
      if (original) await restore(handle, original).catch(() => {});
      throw error;
    }
    return true;
  } finally {
    await handle.close();
  }
}

async function restore(handle: FileHandle, original: Uint8Array): Promise<void> {
  await writeFromStart(handle, original);
  await handle.truncate(original.byteLength);
  await flush(handle);
}

async function writeFromStart(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  let position = 0;
  while (position < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
      bytes,
      position,
      bytes.byteLength - position,
      position
    );
    position += bytesWritten;
  }
}

/** Creates a file that must not exist yet, and removes it again if its content can't be written. */
async function writeNewFile(filePath: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(filePath, 'wx', 0o666);
  try {
    try {
      await handle.writeFile(bytes);
      await flush(handle);
    } finally {
      await handle.close();
    }
  } catch (error) {
    await removeQuietly(filePath);
    throw error;
  }
}

/** Some file systems only report a full disk or an I/O error once the data is flushed. */
async function flush(handle: FileHandle): Promise<void> {
  try {
    await handle.sync();
  } catch (error) {
    if (!SYNC_UNSUPPORTED.has(errorCode(error))) throw error;
  }
}

async function isUnchanged(filePath: string, expected: Stats): Promise<boolean> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    return sameVersion(await handle.stat(), expected);
  } finally {
    await handle.close();
  }
}

function sameVersion(left: Stats, right: Stats): boolean {
  return (
    left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
  );
}

/** Leaves out the file's own name, which may already be as long as the file system allows. */
function temporarySibling(filePath: string): string {
  return path.join(path.dirname(filePath), `.emdash-${randomUUID()}.tmp`);
}

async function removeQuietly(filePath: string): Promise<void> {
  await retryWindowsTransient(() => rm(filePath, { force: true })).catch(() => {});
}

/**
 * On Windows, renaming or removing a file that another program briefly holds open (an editor,
 * antivirus, the indexer) fails; retry a few times over about 400 ms.
 */
async function retryWindowsTransient<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= 5) throw error;
      if (!WINDOWS_TRANSIENT.has(errorCode(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 40 * attempt));
    }
  }
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? '';
}
