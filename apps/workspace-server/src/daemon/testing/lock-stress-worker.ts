import { appendFile, open, readFile, unlink } from 'node:fs/promises';
import { acquireFileLock } from '../lock';

// One starter of `lock.stress.test.ts`: on each message, take the lock, check that it is
// alone in the critical section, append its pid to the log, and release (or die holding it).
export type StressRequest = { lockPath: string; insidePath: string; logPath: string; die: boolean };
export type StressReply = { pid: number; error: string | null };

process.on('message', (request: StressRequest) => {
  void hold(request).then(
    (error) => process.send?.({ pid: process.pid, error } satisfies StressReply),
    (error: unknown) =>
      process.send?.({ pid: process.pid, error: String(error) } satisfies StressReply)
  );
});

async function hold({ lockPath, insidePath, logPath, die }: StressRequest): Promise<string | null> {
  const lock = await acquireFileLock(lockPath, { timeoutMs: 120_000, retryMs: 2 });
  let inside;
  try {
    inside = await open(insidePath, 'wx');
  } catch {
    return `${process.pid} entered while another holder was inside`;
  }
  await inside.close();
  await appendFile(logPath, `${process.pid}\n`);
  const lines = (await readFile(logPath, 'utf8')).trim().split('\n');
  const alone = lines.at(-1) === String(process.pid);
  await unlink(insidePath);
  if (die) {
    // Dies holding the lock, like a start killed mid-start; the next starter takes over.
    const reply: StressReply = { pid: process.pid, error: alone ? null : 'log interleaved' };
    await new Promise((resolve) => process.send?.(reply, resolve));
    process.kill(process.pid, 'SIGKILL');
  }
  await lock.release();
  return alone ? null : `${process.pid} saw another pid appended while holding`;
}
