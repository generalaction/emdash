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
const WINDOWS_RETRY_COUNT = 6;
const WINDOWS_RETRY_DELAY_MS = 10;

function isWindowsTransient(error: unknown): boolean {
  return (
    process.platform === 'win32' &&
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    WINDOWS_TRANSIENT_CODES.has(String((error as { code?: unknown }).code))
  );
}

/** Windows may hold a short-lived handle while another operation replaces a file or folder. */
async function withWindowsTransientRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isWindowsTransient(error) || attempt >= WINDOWS_RETRY_COUNT) throw error;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, WINDOWS_RETRY_DELAY_MS * (attempt + 1))
      );
    }
  }
}

export function createLocalPluginFs(root: string): PluginFs {
  const absRoot = resolve(root);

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
        return await withWindowsTransientRetry(() => fs.readFile(resolveSafe(path), 'utf-8'));
      } catch (error: unknown) {
        if (isFileNotFoundException(error)) return null;
        throw error;
      }
    },
    async write(path: string, content: string): Promise<void> {
      const abs = resolveSafe(path);
      await withWindowsTransientRetry(() => fs.mkdir(dirname(abs), { recursive: true }));
      const tmpPath = `${abs}.${randomUUID()}.tmp`;
      try {
        await withWindowsTransientRetry(() => fs.writeFile(tmpPath, content, 'utf-8'));
        await withWindowsTransientRetry(() => fs.rename(tmpPath, abs));
      } catch (error: unknown) {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        throw error;
      }
    },
    async delete(path: string): Promise<void> {
      const abs = resolveSafe(path);
      // The root is where every plugin path lives; it is never itself a delete target.
      if (abs === absRoot) throw new Error(`Plugin fs: refusing to delete the root: ${path}`);
      await withWindowsTransientRetry(() => fs.rm(abs, { force: true, recursive: true }));
    },
    async exists(path: string): Promise<boolean> {
      try {
        await withWindowsTransientRetry(() => fs.access(resolveSafe(path)));
        return true;
      } catch {
        return false;
      }
    },
    async list(path: string): Promise<string[]> {
      try {
        return await withWindowsTransientRetry(() => fs.readdir(resolveSafe(path)));
      } catch {
        return [];
      }
    },
    async readdir(path: string): Promise<string[]> {
      return withWindowsTransientRetry(() => fs.readdir(resolveSafe(path)));
    },
    async readlink(path: string): Promise<string | null> {
      return withWindowsTransientRetry(() => fs.readlink(resolveSafe(path))).catch(() => null);
    },
    async symlink(target: string, path: string): Promise<void> {
      await withWindowsTransientRetry(() =>
        fs.mkdir(dirname(resolveSafe(path)), { recursive: true })
      );
      await withWindowsTransientRetry(() =>
        fs.symlink(target, resolveSafe(path), 'junction')
      ); // a junction needs no rights on Windows
    },
    async removeLink(path: string): Promise<void> {
      // unlink removes a link or junction itself and refuses a directory, on Windows too.
      const abs = resolveSafe(path);
      try {
        await withWindowsTransientRetry(() => fs.unlink(abs));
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
          await withWindowsTransientRetry(() => fs.rmdir(abs)).catch(() => Promise.reject(error));
          return;
        }
        if (!stat.isSymbolicLink()) throw error;
        await withWindowsTransientRetry(() => fs.rmdir(abs)).catch(() => Promise.reject(error));
      }
    },
    async realpath(path: string): Promise<string | null> {
      try {
        return await withWindowsTransientRetry(() => fs.realpath(resolveSafe(path)));
      } catch (error: unknown) {
        if (isFileNotFoundException(error)) return null;
        throw error;
      }
    },
  };
}
