import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const helperUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'atomic-file.ts')
).href;

// The child rewrites the file in a loop and reports each completed write on stdout.
const writerScript = `
import { readFileSync } from 'node:fs';
import { writeFileAtomically } from ${JSON.stringify(helperUrl)};
const [file, a, b] = process.argv.slice(2);
const contents = [readFileSync(b, 'utf8'), readFileSync(a, 'utf8')];
for (let i = 0; ; i += 1) {
  await writeFileAtomically(file, contents[i % 2]);
  process.stdout.write('w');
}
`;

describe('writeFileAtomically', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-file-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('leaves the old or the new content when the writer is killed mid-write', async () => {
    const file = path.join(root, 'host-settings.json');
    const script = path.join(root, 'writer.mjs');
    const sources = [path.join(root, 'a.txt'), path.join(root, 'b.txt')];
    // Several MiB so a write spans many syscalls and most kills land inside one.
    const contentA = `${JSON.stringify({ shellSetup: 'a'.repeat(4 << 20) })}\n`;
    const contentB = `${JSON.stringify({ shellSetup: 'b'.repeat(4 << 20), tmux: true })}\n`;
    await fs.writeFile(script, writerScript);
    await fs.writeFile(sources[0]!, contentA);
    await fs.writeFile(sources[1]!, contentB);
    await fs.writeFile(file, contentA);

    const seen = new Set<string>();
    for (let round = 0; round < 30; round += 1) {
      const child = spawn(process.execPath, [script, file, ...sources], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const exited = new Promise((resolve) => child.once('exit', resolve));
      // Kill after 1–3 completed writes: the kill lands at an arbitrary point of the next one.
      const killAfter = 1 + (round % 3);
      let writes = 0;
      child.stdout.on('data', (chunk: Buffer) => {
        writes += chunk.length;
        if (writes >= killAfter) child.kill('SIGKILL');
      });
      await exited;

      const onDisk = await fs.readFile(file, 'utf8');
      expect(onDisk === contentA || onDisk === contentB).toBe(true);
      seen.add(onDisk === contentA ? 'a' : 'b');
    }
    expect(seen).toEqual(new Set(['a', 'b']));
  }, 60_000);
});
