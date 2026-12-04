import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_INLINE_PROMPT_CHARS,
  isCmdPlain,
  spillPromptForCmd,
  type PromptSpillResult,
} from './prompt-spill';

// Each run starts the runtime or writes a file, so the timeout follows the run count.
const TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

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

/** The file a pointer names. */
function pointedFile(pointer: string): string {
  const path = /Read the file at (\S+) and/.exec(pointer)?.[1];
  if (!path) throw new Error(`no file in pointer: ${pointer}`);
  return path;
}

describe('isCmdPlain', () => {
  it('accepts letters, digits, space and the listed punctuation', () => {
    expect(isCmdPlain('')).toBe(true);
    expect(isCmdPlain('Fix the login form, then run npm test.')).toBe(true);
    expect(isCmdPlain("it's a.b,c:d;e?f`g$h*i+j=k@l#m~n-o_p/q[r]s{t}")).toBe(true);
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
  ])('refuses %s', (_name, prompt) => {
    expect(isCmdPlain(prompt)).toBe(false);
  });
});

describe('spillPromptForCmd', () => {
  it('leaves a plain prompt on the line', async () => {
    const result = await spill('Fix the login form, then run npm test.');
    expect(result).toMatchObject({
      prompt: 'Fix the login form, then run npm test.',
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

  it('uses the next temp root when the first one has characters not on the allowlist', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-roots-'));
    try {
      const unplain = join(base, 'Jörg 100%');
      const plain = join(base, 'plain');
      await Promise.all([mkdir(unplain), mkdir(plain)]);
      const result = await spill('say "hi"', [unplain, plain]);
      expect(result.spilled).toBe(true);
      expect(pointedFile(result.prompt).startsWith(plain)).toBe(true);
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
    const saved = { TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot };
    try {
      await mkdir(join(base, 'Jörg'));
      await mkdir(join(base, 'Windows', 'Temp'), { recursive: true });
      process.env.TMPDIR = join(base, 'Jörg');
      process.env.SystemRoot = join(base, 'Windows');
      const result = await spill('say "hi"');
      expect(pointedFile(result.prompt).startsWith(join(base, 'Windows', 'Temp'))).toBe(true);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(base, { recursive: true, force: true });
    }
  });

  it('removes the file when cleaned up', async () => {
    const result = await spill('say "hi"');
    const file = pointedFile(result.prompt);
    await result.cleanup();
    await expect(stat(file)).rejects.toThrow();
  });
});

describe('spillPromptForCmd (property)', () => {
  it(
    'puts a prompt on the line only when it is plain, and otherwise only a plain pointer',
    async () => {
      const promptArb = fc.oneof(
        fc.stringMatching(/^[A-Za-z0-9 .,:;?'`$*+=@#~_/[\]{}-]{0,40}$/),
        fc.string({ unit: 'binary', maxLength: 40 }).filter((text) => !text.includes('\0'))
      );
      await fc.assert(
        fc.asyncProperty(promptArb, async (prompt) => {
          const result = await spill(prompt);
          if (result.spilled) {
            expect(isCmdPlain(result.prompt)).toBe(true);
            expect(result.prompt).not.toBe(prompt);
            expect(await readFile(pointedFile(result.prompt), 'utf8')).toBe(prompt);
          } else {
            expect(result.prompt).toBe(prompt);
            expect(isCmdPlain(prompt)).toBe(true);
          }
        }),
        { interruptAfterTimeLimit: TIMEOUT * 0.8, markInterruptAsFailure: true }
      );
    },
    TIMEOUT
  );
});
