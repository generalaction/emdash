import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeFileAtomically, writeFileFlushed } from './atomic-file';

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

describe('writeFileAtomically: permissions', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-file-mode-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function withUmask<T>(mask: number, fn: () => Promise<T>): Promise<T> {
    const previous = process.umask(mask);
    try {
      return await fn();
    } finally {
      process.umask(previous);
    }
  }

  const cases = [0o022, 0o077].flatMap((mask) =>
    [0o600, 0o640, 0o644].map((mode) => [mask, mode] as const)
  );

  it.each(cases)('under umask 0%o keeps an existing file at mode 0%o', async (mask, mode) => {
    const file = path.join(root, 'host-settings.json');
    await fs.writeFile(file, '{}');
    await fs.chmod(file, mode);

    await withUmask(mask, () => writeFileAtomically(file, '{"tmux":true}\n'));

    expect((await fs.stat(file)).mode & 0o777).toBe(mode);
    expect(await fs.readFile(file, 'utf8')).toBe('{"tmux":true}\n');
  });

  it.each([0o022, 0o077])('under umask 0%o creates a new file as writeFile would', async (mask) => {
    const file = path.join(root, 'host-settings.json');

    await withUmask(mask, () => writeFileAtomically(file, '{}\n'));

    expect((await fs.stat(file)).mode & 0o777).toBe(0o666 & ~mask);
  });

  it('keeps the group of an existing file when the writer may set it', async () => {
    const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());
    if (otherGroup === undefined) return; // needs a supplementary group
    const file = path.join(root, 'host-settings.json');
    await fs.writeFile(file, '{}');
    await fs.chown(file, process.getuid!(), otherGroup);
    await fs.chmod(file, 0o640);

    await writeFileAtomically(file, '{"tmux":true}\n');

    const info = await fs.stat(file);
    expect([info.gid, info.mode & 0o777]).toEqual([otherGroup, 0o640]);
  });

  it('creates a kept-aside copy no wider than the original', async () => {
    const file = path.join(root, 'host-settings.json');
    const copy = path.join(root, 'host-settings.json.unparsable-x');
    await fs.writeFile(file, '{');
    await fs.chmod(file, 0o600);

    await withUmask(0o022, () => writeFileFlushed(copy, Buffer.from('{'), 'wx', { like: file }));

    expect((await fs.stat(copy)).mode & 0o777).toBe(0o600);
  });
});

describe('writeFileAtomically: symbolic links', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-file-link-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function expectWrittenThrough(link: string, target: string): Promise<void> {
    await writeFileAtomically(link, '{"tmux":true}\n');
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, 'utf8')).toBe('{"tmux":true}\n');
    for (const dir of new Set([path.dirname(link), path.dirname(target)])) {
      expect((await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    }
  }

  it('writes through a relative link', async () => {
    await fs.mkdir(path.join(root, 'dotfiles'));
    const target = path.join(root, 'dotfiles', 'settings.json');
    await fs.writeFile(target, '{}');
    const link = path.join(root, 'host-settings.json');
    await fs.symlink('dotfiles/settings.json', link);

    await expectWrittenThrough(link, target);
  });

  it('writes through an absolute link and a chain of two links', async () => {
    const target = path.join(root, 'settings.json');
    await fs.writeFile(target, '{}');
    const middle = path.join(root, 'middle.json');
    await fs.symlink(target, middle);
    const link = path.join(root, 'host-settings.json');
    await fs.symlink(middle, link);

    await expectWrittenThrough(middle, target);
    await expectWrittenThrough(link, target);
    expect(await fs.readlink(link)).toBe(middle);
  });

  it('creates the target of a dangling link whose directory exists', async () => {
    const target = path.join(root, 'settings.json');
    const link = path.join(root, 'host-settings.json');
    await fs.symlink(target, link);

    await expectWrittenThrough(link, target);
  });

  it('fails clearly and keeps a dangling link whose target directory is missing', async () => {
    const target = path.join(root, 'missing', 'settings.json');
    const link = path.join(root, 'host-settings.json');
    await fs.symlink(target, link);

    await expect(writeFileAtomically(link, '{}')).rejects.toThrow(
      /symbolic link to .*missing.*does not exist/
    );
    expect(await fs.readlink(link)).toBe(target);
  });

  it('writes through a link to a file on another file system', async () => {
    const other = await fs.mkdtemp(path.join('/dev/shm', 'atomic-file-link-'));
    try {
      if ((await fs.stat(other)).dev === (await fs.stat(root)).dev) return; // needs two mounts
      const target = path.join(other, 'settings.json');
      await fs.writeFile(target, '{}');
      const link = path.join(root, 'host-settings.json');
      await fs.symlink(target, link);

      await expectWrittenThrough(link, target);
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });
});

describe('writeFileAtomically: failures', () => {
  it('removes its temporary file when the replacement fails', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-file-fail-'));
    try {
      // A directory in place of the settings file makes the rename fail after the write.
      const file = path.join(root, 'host-settings.json');
      await fs.mkdir(file);

      await expect(writeFileAtomically(file, '{}')).rejects.toThrow();
      expect(await fs.readdir(root)).toEqual(['host-settings.json']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
