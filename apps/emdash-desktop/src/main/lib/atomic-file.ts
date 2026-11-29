import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Writes `data` to `path` through a temporary sibling file so readers never see
 * a partial file. Creates the parent directory, removes the temporary file when
 * any step fails, and rethrows so callers decide how to report the failure.
 */
export function writeFileAtomically(path: string, data: string): void {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporaryPath, data, { encoding: 'utf8', mode: 0o600 });
    replaceFile(temporaryPath, path);
  } catch (error) {
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      // Best effort only.
    }
    throw error;
  }
}

function replaceFile(temporaryPath: string, path: string): void {
  try {
    renameSync(temporaryPath, path);
  } catch (error) {
    if (!isReplaceConflict(error)) throw error;
    // Windows does not consistently allow rename-over-existing. Preserve the
    // atomic path on other platforms and use the smallest possible gap here.
    rmSync(path, { force: true });
    renameSync(temporaryPath, path);
  }
}

function isReplaceConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    ['EEXIST', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')
  );
}
