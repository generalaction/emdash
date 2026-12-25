import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { PluginFs } from '#primitives/plugin-fs/api';

function isFileNotFoundException(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const WINDOWS_TRANSIENT_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const WINDOWS_RETRY_COUNT = 5;
const WINDOWS_RETRY_DELAY_MS = 5;

function isWindowsTransient(error: unknown, includeBusyOnly = false): boolean {
  if (process.platform !== 'win32' || !error || typeof error !== 'object' || !('code' in error)) {
    return false;
  }
  const code = String((error as { code?: unknown }).code);
  return code === 'EBUSY' || (!includeBusyOnly && WINDOWS_TRANSIENT_CODES.has(code));
}

async function retryWindowsTransient<T>(operation: () => Promise<T>, busyOnly = false): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isWindowsTransient(error, busyOnly) || attempt >= WINDOWS_RETRY_COUNT) throw error;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, WINDOWS_RETRY_DELAY_MS * (attempt + 1))
      );
    }
  }
}

async function readWithWindowsRetry(abs: string): Promise<string> {
  try {
    return await retryWindowsTransient(() => fs.readFile(abs, 'utf-8'), true);
  } catch (error) {
    if (!isWindowsTransient(error) || !error || typeof error !== 'object' || !('code' in error)) {
      throw error;
    }
    try {
      const stat = await fs.lstat(abs);
      if (stat.isDirectory()) throw error;
    } catch (statError) {
      if (statError === error) throw error;
      throw error;
    }
    return retryWindowsTransient(() => fs.readFile(abs, 'utf-8'));
  }
}

export type LocalPluginFs = PluginFs & {
  /** Copy a regular file while preserving its mode for config backups. */
  copy?(source: string, destination: string): Promise<void>;
};

export function createLocalPluginFs(
  root: string,
  options: { followLinks?: boolean } = {}
): LocalPluginFs {
  const absRoot = resolve(root);
  const followLinks = options.followLinks ?? false;

  function resolveSafe(path: string): string {
    const abs = resolve(join(absRoot, path));
    const rootWithSep = absRoot.endsWith(sep) ? absRoot : absRoot + sep;
    const absWithSep = abs.endsWith(sep) ? abs : abs + sep;
    if (!absWithSep.startsWith(rootWithSep) && abs !== absRoot) {
      throw new Error(`Plugin fs: path escape attempt: ${path}`);
    }
    return abs;
  }

  return {
    async read(path: string): Promise<string | null> {
      try {
        return await readWithWindowsRetry(resolveSafe(path));
      } catch (error: unknown) {
        if (isFileNotFoundException(error)) return null;
        throw error;
      }
    },
    async write(path: string, content: string): Promise<void> {
      const requested = resolveSafe(path);
      let target = requested;
      let mode = 0o600;
      try {
        const linkStat = await fs.lstat(requested);
        if (followLinks && linkStat.isSymbolicLink()) {
          const real = await fs.realpath(requested);
          const realStat = await fs.stat(real);
          if (!realStat.isFile()) {
            throw new Error(`Plugin fs: symlink target is not a regular file: ${path}`);
          }
          target = real;
          mode = realStat.mode & 0o7777;
        } else {
          mode = (await fs.stat(requested)).mode & 0o7777;
        }
      } catch (error: unknown) {
        if (!isFileNotFoundException(error)) throw error;
      }
      await retryWindowsTransient(() => fs.mkdir(dirname(target), { recursive: true }));
      const tmpPath = `${target}.${randomUUID()}.tmp`;
      try {
        await retryWindowsTransient(() =>
          fs.writeFile(tmpPath, content, { encoding: 'utf-8', mode })
        );
        await retryWindowsTransient(() => fs.chmod(tmpPath, mode));
        await retryWindowsTransient(() => fs.rename(tmpPath, target));
      } catch (error: unknown) {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        throw error;
      }
    },
    async copy(source: string, destination: string): Promise<void> {
      const sourceAbs = resolveSafe(source);
      const destinationAbs = resolveSafe(destination);
      const sourceStat = await fs.stat(sourceAbs);
      if (!sourceStat.isFile()) {
        throw new Error(`Plugin fs: backup source is not a regular file: ${source}`);
      }
      const content = await fs.readFile(sourceAbs);
      const tmpPath = `${destinationAbs}.${randomUUID()}.tmp`;
      await retryWindowsTransient(() => fs.mkdir(dirname(destinationAbs), { recursive: true }));
      try {
        const mode = sourceStat.mode & 0o7777;
        await retryWindowsTransient(() => fs.writeFile(tmpPath, content, { mode }));
        await retryWindowsTransient(() => fs.chmod(tmpPath, mode));
        await retryWindowsTransient(() => fs.rename(tmpPath, destinationAbs));
      } catch (error: unknown) {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        throw error;
      }
    },
    async delete(path: string): Promise<void> {
      const abs = resolveSafe(path);
      // The root is where every plugin path lives; it is never itself a delete target.
      if (abs === absRoot) throw new Error(`Plugin fs: refusing to delete the root: ${path}`);
      await fs.rm(abs, { force: true, recursive: true, maxRetries: 5, retryDelay: 10 });
    },
    async exists(path: string): Promise<boolean> {
      try {
        await fs.access(resolveSafe(path));
        return true;
      } catch {
        return false;
      }
    },
    async list(path: string): Promise<string[]> {
      try {
        return await fs.readdir(resolveSafe(path));
      } catch {
        return [];
      }
    },
    async readdir(path: string): Promise<string[]> {
      return fs.readdir(resolveSafe(path));
    },
    async readlink(path: string): Promise<string | null> {
      return fs.readlink(resolveSafe(path)).catch(() => null);
    },
    async symlink(target: string, path: string): Promise<void> {
      await fs.mkdir(dirname(resolveSafe(path)), { recursive: true });
      await fs.symlink(target, resolveSafe(path), 'junction'); // a junction needs no rights on Windows
    },
    async removeLink(path: string): Promise<void> {
      // unlink removes a link or junction itself and refuses a directory, on Windows too.
      const abs = resolveSafe(path);
      try {
        await fs.unlink(abs);
      } catch (error) {
        // Windows cannot unlink a junction to a network path, and lstat cannot see it; rmdir
        // removes it. Never for a real directory, and never recursively.
        let stat;
        try {
          stat = await fs.lstat(abs);
        } catch (lstatError: unknown) {
          // A network junction can disappear from lstat on Windows. Only that explicit
          // not-found case permits the non-recursive fallback. Permission failures must surface.
          if (
            !lstatError ||
            typeof lstatError !== 'object' ||
            !('code' in lstatError) ||
            (lstatError as { code?: unknown }).code !== 'ENOENT'
          ) {
            throw error;
          }
          await retryWindowsTransient(() => fs.rmdir(abs), true).catch(() => Promise.reject(error));
          return;
        }
        if (!stat.isSymbolicLink()) throw error;
        await retryWindowsTransient(() => fs.rmdir(abs), true).catch(() => Promise.reject(error));
      }
    },
    async realpath(path: string): Promise<string | null> {
      try {
        return await fs.realpath(resolveSafe(path));
      } catch (error: unknown) {
        if (isFileNotFoundException(error)) return null;
        throw error;
      }
    },
  };
}
