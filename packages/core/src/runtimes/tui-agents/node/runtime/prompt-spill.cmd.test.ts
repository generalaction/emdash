import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupStalePromptSpills,
  MAX_CMD_PROMPT_CHARS,
  MAX_INLINE_PROMPT_CHARS,
  isCmdPlain,
  spillLargePrompt,
  spillPromptForCmd,
  type PromptSpillResult,
} from './prompt-spill';

// A first prompt that reaches the agent through a cmd.exe command line is put on that line only
// when every character is one cmd.exe and the agent's argument parser pass through unchanged;
// otherwise it goes to a file and the line carries a pointer to it, built only from such
// characters itself.

const spills: PromptSpillResult[] = [];
afterEach(async () => {
  await Promise.all(spills.splice(0).map((spill) => spill.cleanup()));
});

async function spill(prompt: string, tempRoots?: string[]): Promise<PromptSpillResult> {
  const result = await spillPromptForCmd(prompt, tempRoots ? { tempRoots } : {});
  spills.push(result);
  return result;
}

/** A path with `/` separators, as pointers name files. */
const slashed = (path: string) => path.replaceAll('\\', '/');

/** The file a pointer names. */
function pointedFile(pointer: string): string {
  const path = /Read the file at (.+) and complete the task/.exec(pointer)?.[1];
  if (!path) throw new Error(`no file in pointer: ${pointer}`);
  return path;
}

describe('isCmdPlain', () => {
  it('accepts letters, digits, space and the listed punctuation', () => {
    expect(isCmdPlain('')).toBe(true);
    expect(isCmdPlain('Fix the login form then run npm test.')).toBe(true);
    expect(isCmdPlain('a.b:c_d/e#f$g+h-i 7')).toBe(true);
  });

  it.each([
    ['a prompt containing percent signs', 'use 100% of it'],
    ['a prompt containing double quotes', 'say "hi"'],
    ['a prompt containing a caret', 'a^b'],
    ['a prompt containing an ampersand', 'R&D'],
    ['a prompt containing a pipe', 'a | b'],
    ['a prompt containing angle brackets', 'a < b > c'],
    ['a prompt containing parentheses', 'f(x)'],
    ['a prompt containing exclamation marks', 'done!'],
    ['a prompt containing a backslash', 'C:\\Users'],
    ['a prompt containing a line break', 'one\ntwo'],
    ['a prompt containing a carriage return', 'one\rtwo'],
    ['a prompt containing a tab', 'one\ttwo'],
    ['a prompt containing letters beyond ASCII', 'café'],
    ['a prompt containing an emoji', 'ok 🎉'],
    ['a prompt containing a comma', 'a,b'],
    ['a prompt containing a semicolon', 'a;b'],
    ['a prompt containing an equals sign', 'a=b'],
    ['a prompt containing an asterisk', '*.ts'],
    ['a prompt containing a question mark', 'a?b'],
    ['a prompt containing square brackets', '[ab]'],
    ['a prompt containing braces', '{a}'],
    ['a prompt containing an apostrophe', "it's"],
    ['a prompt containing a backtick', 'a`b'],
    ['a prompt containing an at sign', '@file'],
    ['a prompt containing a tilde', '~x'],
  ])('refuses %s', (_name, prompt) => {
    expect(isCmdPlain(prompt)).toBe(false);
  });
});

describe('spillPromptForCmd', () => {
  it('leaves a plain prompt on the line', async () => {
    const result = await spill('Fix the login form then run npm test.');
    expect(result).toMatchObject({
      prompt: 'Fix the login form then run npm test.',
      spilled: false,
    });
  });

  it('writes any other prompt to a file, exactly, and passes a plain pointer', async () => {
    const prompt = 'Line one with 100% and "quotes" and !x! and ^ & | <>\r\nline two café 🎉\n';
    const result = await spill(prompt);
    expect(result.spilled).toBe(true);
    expect(isCmdPlain(result.prompt)).toBe(true);
    expect(await readFile(pointedFile(result.prompt), 'utf8')).toBe(prompt);
  });

  it('writes a plain prompt longer than the inline limit to a file too', async () => {
    const prompt = 'a'.repeat(MAX_INLINE_PROMPT_CHARS + 1);
    const result = await spill(prompt);
    expect(result.spilled).toBe(true);
    expect(isCmdPlain(result.prompt)).toBe(true);
    expect(await readFile(pointedFile(result.prompt), 'utf8')).toBe(prompt);
  });

  it('keeps a plain prompt within the cmd.exe limit on the line and writes a longer one to a file', async () => {
    const fits = 'ab '.repeat(2_000).slice(0, 4_096);
    expect(MAX_CMD_PROMPT_CHARS).toBe(4_096);
    expect(await spill(fits)).toMatchObject({ prompt: fits, spilled: false });
    const longer = `${fits}x`;
    const result = await spill(longer);
    expect(result.spilled).toBe(true);
    expect(await readFile(pointedFile(result.prompt), 'utf8')).toBe(longer);
  });

  it('uses the next temp root when the first one has characters not on the allowlist', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-roots-'));
    try {
      const unplain = join(base, 'Jörg 100%');
      const plain = join(base, 'plain');
      await Promise.all([mkdir(unplain), mkdir(plain)]);
      const result = await spill('say "hi"', [unplain, plain]);
      expect(result.spilled).toBe(true);
      expect(pointedFile(result.prompt).startsWith(slashed(plain))).toBe(true);
      expect(await readFile(pointedFile(result.prompt), 'utf8')).toBe('say "hi"');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('refuses, writing nothing, when no temp root is plain', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-roots-'));
    try {
      const roots = [join(base, 'Jörg'), join(base, 'R&D')];
      await Promise.all(roots.map((root) => mkdir(root)));
      const result = await spill('say "hi"', roots);
      expect(result).toMatchObject({ spilled: false, refused: true });
      for (const root of roots) expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('names a Windows path in the pointer with forward slashes', async () => {
    const written: string[] = [];
    const result = await spillPromptForCmd('say "hi"', {
      tempRoots: ['C:\\Users\\test\\Temp'],
      makeTempDir: async (root) => `${root}\\emdash-tui-prompt-AbC123`,
      writeContextFile: async (filePath) => {
        written.push(filePath);
      },
      removeTempDir: async () => undefined,
    });
    expect(result.spilled).toBe(true);
    expect(isCmdPlain(result.prompt)).toBe(true);
    expect(pointedFile(result.prompt)).toBe(
      'C:/Users/test/Temp/emdash-tui-prompt-AbC123/task-context.md'
    );
    expect(written).toHaveLength(1);
  });

  it("falls back to Windows' own Temp folder when the user's temp path is not plain", async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-roots-'));
    // tmpdir() reads TMPDIR on POSIX systems and TEMP or TMP on Windows: set all three.
    const saved = Object.fromEntries(
      ['TMPDIR', 'TEMP', 'TMP', 'SystemRoot'].map((key) => [key, process.env[key]])
    );
    try {
      await mkdir(join(base, 'Jörg'));
      await mkdir(join(base, 'Windows', 'Temp'), { recursive: true });
      for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = join(base, 'Jörg');
      process.env.SystemRoot = join(base, 'Windows');
      const record = join(base, 'record.txt');
      const result = await spillPromptForCmd('say "hi"', { fallbackRecord: record });
      spills.push(result);
      expect(pointedFile(result.prompt).startsWith(slashed(join(base, 'Windows', 'Temp')))).toBe(
        true
      );
      // The folder is recorded, since the stale sweep cannot list that shared folder.
      const folder = pointedFile(result.prompt).replace(/\/task-context\.md$/, '');
      expect((await readFile(record, 'utf8')).split('\n').map(slashed)).toContain(folder);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(base, { recursive: true, force: true });
    }
  });

  it('never writes through a file already in the folder', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cmd-spill-existing-'));
    try {
      await writeFile(join(directory, 'task-context.md'), 'already here');
      const result = await spillLargePrompt('x'.repeat(MAX_INLINE_PROMPT_CHARS + 1), {
        createTempDir: async () => directory,
        removeTempDir: async () => undefined,
      });
      expect(result.spilled).toBe(false);
      expect(await readFile(join(directory, 'task-context.md'), 'utf8')).toBe('already here');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('removes the file when cleaned up', async () => {
    const result = await spill('say "hi"');
    const file = pointedFile(result.prompt);
    await result.cleanup();
    await expect(stat(file)).rejects.toThrow();
  });
});

describe('cleanupStalePromptSpills', () => {
  it('removes recorded prompt folders older than a day and keeps the rest recorded', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-sweep-'));
    try {
      const old = join(base, 'emdash-tui-prompt-old123');
      const recent = join(base, 'emdash-tui-prompt-new123');
      const other = join(base, 'not-a-prompt-folder');
      const gone = join(base, 'emdash-tui-prompt-gone12');
      const file = join(base, 'emdash-tui-prompt-file12');
      await Promise.all([old, recent, other].map((folder) => mkdir(folder)));
      await writeFile(file, 'not a folder');
      await writeFile(join(old, 'task-context.md'), 'old');
      const dayAndMore = (Date.now() - 25 * 60 * 60 * 1_000) / 1_000;
      await Promise.all([old, other, file].map((entry) => utimes(entry, dayAndMore, dayAndMore)));
      const record = join(base, 'record.txt');
      await writeFile(
        record,
        [old, recent, other, gone, file, old].map((entry) => `${entry}\n`).join('')
      );

      await cleanupStalePromptSpills({ fallbackRecord: record, listTempEntries: async () => [] });

      await expect(stat(old)).rejects.toThrow();
      expect((await stat(recent)).isDirectory()).toBe(true);
      expect((await stat(other)).isDirectory()).toBe(true);
      expect(await readFile(file, 'utf8')).toBe('not a folder');
      expect(await readFile(record, 'utf8')).toBe(`${recent}\n`);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('does nothing when no folder was recorded', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-sweep-'));
    try {
      const record = join(base, 'record.txt');
      await cleanupStalePromptSpills({ fallbackRecord: record, listTempEntries: async () => [] });
      expect(await readdir(base)).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  // POSIX systems report each folder's owner; Windows reports none.
  it.skipIf(!process.getuid)('keeps a recorded folder another user owns', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-sweep-'));
    const getuid = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1);
    try {
      const folder = join(base, 'emdash-tui-prompt-other1');
      await mkdir(folder);
      const dayAndMore = (Date.now() - 25 * 60 * 60 * 1_000) / 1_000;
      await utimes(folder, dayAndMore, dayAndMore);
      const record = join(base, 'record.txt');
      await writeFile(record, `${folder}\n`);
      await cleanupStalePromptSpills({ fallbackRecord: record, listTempEntries: async () => [] });
      expect((await stat(folder)).isDirectory()).toBe(true);
    } finally {
      getuid.mockRestore();
      await rm(base, { recursive: true, force: true });
    }
  });

  it("records only folders in Windows' own Temp folder", async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-sweep-'));
    const saved = Object.fromEntries(
      ['TMPDIR', 'TEMP', 'TMP', 'SystemRoot'].map((key) => [key, process.env[key]])
    );
    try {
      await mkdir(join(base, 'plain'));
      for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = join(base, 'plain');
      process.env.SystemRoot = join(base, 'Windows');
      const record = join(base, 'record.txt');
      const fromUserTemp = await spillPromptForCmd('say "hi"', { fallbackRecord: record });
      spills.push(fromUserTemp);
      const fromGivenRoot = await spillPromptForCmd('say "hi"', {
        fallbackRecord: record,
        tempRoots: [join(base, 'plain')],
      });
      spills.push(fromGivenRoot);
      expect(fromUserTemp.spilled && fromGivenRoot.spilled).toBe(true);
      await expect(stat(record)).rejects.toThrow();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(base, { recursive: true, force: true });
    }
  });
});
