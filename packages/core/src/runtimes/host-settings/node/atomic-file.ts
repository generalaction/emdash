import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';

/** Writes and flushes a file; `wx` refuses to replace an existing one. */
export async function writeFileFlushed(
  filePath: string,
  data: string | Uint8Array,
  flag: 'w' | 'wx'
): Promise<void> {
  const handle = await open(filePath, flag);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Replaces `filePath` through a flushed temporary file in the same directory, so a crash
 * at any point leaves either the old or the new content.
 */
export async function writeFileAtomically(filePath: string, data: string): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await writeFileFlushed(temporaryPath, data, 'wx');
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}
