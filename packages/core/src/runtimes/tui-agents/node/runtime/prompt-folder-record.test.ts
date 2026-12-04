import {
  link,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupStalePromptSpills,
  promptFolderRecordPath,
  spillPromptForCmd,
} from './prompt-spill';

// Prompt folders made in Windows' own Temp folder are listed in a record in the user's own data
// directory. The startup sweep removes the listed folders older than a day. It reads and writes
// the record only on Windows, never through a link, and removes only real folders with the prompt
// folder name directly in that Temp folder, without following links inside them.

const DAY_AND_MORE_AGO = (Date.now() - 25 * 60 * 60 * 1_000) / 1_000;

let base: string;
let systemTemp: string;
let record: string;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'prompt-folder-record-'));
  systemTemp = join(base, 'Windows', 'Temp');
  record = join(base, 'data', 'tui-prompt-folders.txt');
  await mkdir(systemTemp, { recursive: true });
  await mkdir(join(base, 'data'));
  saved = Object.fromEntries(
    ['TMPDIR', 'TEMP', 'TMP', 'SystemRoot'].map((key) => [key, process.env[key]])
  );
  process.env.SystemRoot = join(base, 'Windows');
});

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(base, { recursive: true, force: true });
});

async function oldFolder(name: string): Promise<string> {
  const folder = join(systemTemp, name);
  await mkdir(folder);
  await writeFile(join(folder, 'task-context.md'), 'old');
  await utimes(folder, DAY_AND_MORE_AGO, DAY_AND_MORE_AGO);
  return folder;
}

/** Creates a link, or skips the test where this machine does not allow one. */
async function linkOrSkip(
  skip: () => void,
  target: string,
  path: string,
  type?: 'dir' | 'junction'
) {
  try {
    await symlink(target, path, type);
  } catch {
    skip();
  }
}

const sweep = () =>
  cleanupStalePromptSpills({ fallbackRecord: record, listTempEntries: async () => [] });

describe('promptFolderRecordPath', () => {
  it('keeps the record in the data directory on Windows, and in ~/.emdash without one', () => {
    expect(promptFolderRecordPath('win32', 'C:\\data', 'C:\\Users\\me')).toBe(
      join('C:\\data', 'tui-prompt-folders.txt')
    );
    expect(promptFolderRecordPath('win32', undefined, 'C:\\Users\\me')).toBe(
      join('C:\\Users\\me', '.emdash', 'tui-prompt-folders.txt')
    );
  });

  it.each(['linux', 'darwin'] as const)('has no record on %s', (platform) => {
    expect(promptFolderRecordPath(platform, '/data', '/home/me')).toBeUndefined();
  });
});

describe('cleanupStalePromptSpills with recorded folders', () => {
  it('removes recorded folders older than a day and keeps the rest recorded', async () => {
    const old = await oldFolder('emdash-tui-prompt-old123');
    const recent = join(systemTemp, 'emdash-tui-prompt-new123');
    await mkdir(recent);
    const other = await oldFolder('not-a-prompt-folder');
    const elsewhere = join(base, 'emdash-tui-prompt-else12');
    await mkdir(elsewhere);
    await utimes(elsewhere, DAY_AND_MORE_AGO, DAY_AND_MORE_AGO);
    const file = join(systemTemp, 'emdash-tui-prompt-file12');
    await writeFile(file, 'not a folder');
    await utimes(file, DAY_AND_MORE_AGO, DAY_AND_MORE_AGO);
    const gone = join(systemTemp, 'emdash-tui-prompt-gone12');
    const listed = [old, recent, other, elsewhere, file, gone, old];
    await writeFile(record, listed.map((entry) => `${entry}\n`).join(''));

    await sweep();

    await expect(stat(old)).rejects.toThrow();
    for (const kept of [recent, other, elsewhere])
      expect((await stat(kept)).isDirectory()).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('not a folder');
    expect(await readFile(record, 'utf8')).toBe(`${recent}\n`);
  });

  it('writes a new record instead of changing the file in place', async () => {
    const old = await oldFolder('emdash-tui-prompt-old123');
    await writeFile(record, `${old}\n`);
    const second = join(base, 'data', 'second-name.txt');
    await link(record, second);

    await sweep();

    expect(await readFile(second, 'utf8')).toBe(`${old}\n`);
    expect(await readFile(record, 'utf8')).toBe('');
  });

  it('leaves a link at the record path and its target alone', async ({ skip }) => {
    const target = join(base, 'target.txt');
    await writeFile(target, 'contents to keep\n');
    await linkOrSkip(skip, target, record);
    const old = await oldFolder('emdash-tui-prompt-old123');

    await sweep();
    // A user temp folder that is not plain makes the prompt go to Windows' own Temp folder.
    await mkdir(join(base, 'Jörg'));
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = join(base, 'Jörg');
    const spill = await spillPromptForCmd('say "hi"', { fallbackRecord: record });
    expect(spill.spilled).toBe(true);
    await spill.cleanup();

    expect(await readFile(target, 'utf8')).toBe('contents to keep\n');
    expect((await lstat(record)).isSymbolicLink()).toBe(true);
    expect((await stat(old)).isDirectory()).toBe(true);
  });

  // POSIX systems report each file's owner; Windows reports none. `process.getuid` is asked once
  // for the record, then once per recorded folder.
  it.skipIf(!process.getuid)('ignores a record the user does not own', async () => {
    const old = await oldFolder('emdash-tui-prompt-old123');
    await writeFile(record, `${old}\n`);
    const uid = process.getuid!();
    const getuid = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    try {
      await sweep();
    } finally {
      getuid.mockRestore();
    }
    expect((await stat(old)).isDirectory()).toBe(true);
    expect(await readFile(record, 'utf8')).toBe(`${old}\n`);
  });

  it.skipIf(!process.getuid)('keeps a recorded folder the user does not own', async () => {
    const old = await oldFolder('emdash-tui-prompt-old123');
    await writeFile(record, `${old}\n`);
    const uid = process.getuid!();
    const getuid = vi
      .spyOn(process, 'getuid')
      .mockReturnValueOnce(uid)
      .mockReturnValue(uid + 1);
    try {
      await sweep();
    } finally {
      getuid.mockRestore();
    }
    expect((await stat(old)).isDirectory()).toBe(true);
  });

  it('reads only the first 512 recorded entries', async () => {
    const old = await oldFolder('emdash-tui-prompt-old123');
    const missing = Array.from({ length: 512 }, (_, index) => join(systemTemp, `gone-${index}`));
    await writeFile(record, [...missing, old].map((entry) => `${entry}\n`).join(''));

    await sweep();

    expect((await stat(old)).isDirectory()).toBe(true);
  });

  it('reads only the start of a very long record', async () => {
    const old = await oldFolder('emdash-tui-prompt-old123');
    await writeFile(record, `${'x'.repeat(1024 * 1024)}\n${old}\n`);

    await sweep();

    expect((await stat(old)).isDirectory()).toBe(true);
  });

  it('leaves a link recorded in place of a folder, and its target, alone', async ({ skip }) => {
    const target = join(base, 'kept');
    await mkdir(target);
    await writeFile(join(target, 'keep.txt'), 'keep');
    await utimes(target, DAY_AND_MORE_AGO, DAY_AND_MORE_AGO);
    const linked = join(systemTemp, 'emdash-tui-prompt-link12');
    await linkOrSkip(skip, target, linked, 'junction');
    await lutimes(linked, DAY_AND_MORE_AGO, DAY_AND_MORE_AGO).catch(() => undefined);
    await writeFile(record, `${linked}\n`);

    await sweep();

    expect((await lstat(linked)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('removes a recorded folder holding a link without touching what the link names', async ({
    skip,
  }) => {
    const target = join(base, 'kept');
    await mkdir(target);
    await writeFile(join(target, 'keep.txt'), 'keep');
    const old = await oldFolder('emdash-tui-prompt-old123');
    await linkOrSkip(skip, target, join(old, 'inside'), 'junction');
    await utimes(old, DAY_AND_MORE_AGO, DAY_AND_MORE_AGO);
    await writeFile(record, `${old}\n`);

    await sweep();

    await expect(stat(old)).rejects.toThrow();
    expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('reads and writes no record at the old place in the temp folder', async () => {
    const old = await oldFolder('emdash-tui-prompt-old123');
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = base;
    const oldPlace = join(base, 'emdash-tui-prompt-folders.txt');
    await writeFile(oldPlace, `${old}\n`);

    await cleanupStalePromptSpills({ listTempEntries: async () => [] });

    expect((await stat(old)).isDirectory()).toBe(true);
    expect(await readFile(oldPlace, 'utf8')).toBe(`${old}\n`);
  });
});
