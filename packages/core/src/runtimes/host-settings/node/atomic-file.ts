import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, open, readlink, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * Writes and flushes a file; `wx` refuses to replace an existing one. With `like`, the file
 * is created private (0600) before any content is written and then given that file's owner
 * and mode; without it, it is created as `writeFile` would (0666 less the umask).
 */
export async function writeFileFlushed(
  filePath: string,
  data: string | Uint8Array,
  flag: 'w' | 'wx',
  options: { like?: string | null } = {}
): Promise<void> {
  const like = options.like ? await stat(options.like).catch(() => null) : null;
  const handle = await open(filePath, flag, like ? 0o600 : 0o666);
  try {
    await handle.writeFile(data);
    if (like) await matchOwnerAndMode(handle, like);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Replaces `filePath` through a flushed temporary file in the same directory, so a crash
 * at any point leaves either the old or the new content. A symbolic link is followed and its
 * final target replaced, so the link survives; the replacement keeps the target's owner and
 * mode.
 */
export async function writeFileAtomically(filePath: string, data: string): Promise<void> {
  const target = await resolveLinkTarget(filePath);
  const temporaryPath = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}-${randomUUID()}.tmp`
  );
  try {
    await writeFileFlushed(temporaryPath, data, 'wx', { like: target });
    await rename(temporaryPath, target);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    if (target !== filePath && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `${filePath} is a symbolic link to ${target}, whose directory does not exist`,
        { cause: error }
      );
    }
    throw error;
  }
}

/** Follows a chain of symbolic links to the path that is (or would be) a regular file. */
async function resolveLinkTarget(filePath: string): Promise<string> {
  let current = filePath;
  for (let hops = 0; hops < 40; hops += 1) {
    let info: Stats;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return current;
      throw error;
    }
    if (!info.isSymbolicLink()) return current;
    const directory = await realpath(path.dirname(current));
    current = path.resolve(directory, await readlink(current));
  }
  throw new Error(`Too many symbolic links resolving ${filePath}`);
}

/**
 * Gives a new file the owner and mode of `like`. If the owner can't be matched, group and
 * other access are dropped, so the file is never readable by more users than the original.
 */
async function matchOwnerAndMode(
  handle: Awaited<ReturnType<typeof open>>,
  like: Stats
): Promise<void> {
  let mode = like.mode & 0o777;
  const created = await handle.stat();
  if (created.uid !== like.uid || created.gid !== like.gid) {
    try {
      await handle.chown(like.uid, like.gid);
    } catch {
      mode &= 0o700;
    }
  }
  await handle.chmod(mode);
}
