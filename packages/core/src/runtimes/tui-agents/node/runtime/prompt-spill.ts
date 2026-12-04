import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Keep provider argv comfortably below the lowest practical OS command-line limit. */
export const MAX_INLINE_PROMPT_CHARS = 16_384;
/**
 * The longest prompt left on a line cmd.exe reads. cmd.exe takes at most 8,191 characters per line,
 * after a `.cmd` wrapper expands `%*` with its own paths, so this leaves room for the rest.
 */
export const MAX_CMD_PROMPT_CHARS = 4_096;

const TEMP_DIR_PREFIX = 'emdash-tui-prompt-';
const CONTEXT_FILE_NAME = 'task-context.md';
const STALE_PROMPT_AGE_MS = 24 * 60 * 60 * 1_000;

export type PromptSpillResult = {
  prompt: string;
  spilled: boolean;
  cleanup: () => Promise<void>;
  /** No file could be written where its pointer stays plain: the prompt must not be sent. */
  refused?: true;
};

export type PromptSpillDeps = {
  maxChars?: number;
  createTempDir?: () => Promise<string>;
  writeContextFile?: (filePath: string, contents: string) => Promise<void>;
  removeTempDir?: (directory: string) => Promise<void>;
  onError?: (error: unknown, promptLength: number) => void;
  pointerMessage?: (filePath: string) => string;
};

export type StalePromptCleanupDeps = {
  now?: () => number;
  listTempEntries?: () => Promise<Array<{ name: string; isDirectory: boolean }>>;
  statTempEntry?: (name: string) => Promise<{ mtimeMs: number }>;
  removeTempEntry?: (name: string) => Promise<void>;
  onError?: (error: unknown) => void;
};

const noopCleanup = (): Promise<void> => Promise.resolve();

export function buildPromptPointerMessage(filePath: string): string {
  return (
    `The full task context was too large to pass on the command line, so it has ` +
    `been written to a file. Read the file at ${filePath} and complete the task ` +
    `described in it.`
  );
}

/**
 * Spill a large prompt on the machine that hosts the TUI runtime. The returned pointer is still
 * delivered through the provider's normal prompt path, so provider permission behavior is
 * unchanged.
 */
export async function spillLargePrompt(
  prompt: string,
  deps: PromptSpillDeps = {}
): Promise<PromptSpillResult> {
  const maxChars = deps.maxChars ?? MAX_INLINE_PROMPT_CHARS;
  if (prompt.length <= maxChars) {
    return { prompt, spilled: false, cleanup: noopCleanup };
  }

  const createTempDir = deps.createTempDir ?? (() => mkdtemp(join(tmpdir(), TEMP_DIR_PREFIX)));
  const writeContextFile =
    deps.writeContextFile ??
    ((filePath: string, contents: string) =>
      writeFile(filePath, contents, { mode: 0o600, flag: 'wx' }));
  const removeTempDir =
    deps.removeTempDir ?? ((directory: string) => rm(directory, { recursive: true, force: true }));

  let directory: string | undefined;
  try {
    directory = await createTempDir();
    const filePath = join(directory, CONTEXT_FILE_NAME);
    await writeContextFile(filePath, prompt);
    const createdDirectory = directory;
    return {
      prompt: (deps.pointerMessage ?? buildPromptPointerMessage)(filePath),
      spilled: true,
      cleanup: () => removeTempDir(createdDirectory),
    };
  } catch (error) {
    if (directory) await removeTempDir(directory).catch(() => undefined);
    deps.onError?.(error, prompt.length);
    return { prompt, spilled: false, cleanup: noopCleanup };
  }
}

/** Best-effort crash recovery for prompt directories left by an earlier runtime process. */
export async function cleanupStalePromptSpills(deps: StalePromptCleanupDeps = {}): Promise<void> {
  const listTempEntries =
    deps.listTempEntries ??
    (async () =>
      (await readdir(tmpdir(), { withFileTypes: true })).map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
      })));
  const statTempEntry = deps.statTempEntry ?? (async (name: string) => stat(join(tmpdir(), name)));
  const removeTempEntry =
    deps.removeTempEntry ??
    ((name: string) => rm(join(tmpdir(), name), { recursive: true, force: true }));

  try {
    const entries = await listTempEntries();
    await Promise.all(
      entries.flatMap((entry) => {
        if (!entry.isDirectory || !entry.name.startsWith(TEMP_DIR_PREFIX)) return [];
        return [
          (async () => {
            const metadata = await statTempEntry(entry.name);
            if ((deps.now?.() ?? Date.now()) - metadata.mtimeMs < STALE_PROMPT_AGE_MS) return;
            await removeTempEntry(entry.name);
          })(),
        ];
      })
    );
  } catch (error) {
    deps.onError?.(error);
  }
}

/**
 * Characters that every layer between the app and an agent started through cmd.exe hands on
 * unchanged: cmd.exe's own parse, the second parse a `.cmd` wrapper gives `%*`, batch argument
 * splitting (`%1`..`%9`, `shift`, `for`: delimiters space, `,`, `;`, `=`, and wildcards in `for`),
 * and the usual Windows argument parsers (MSVC and `CommandLineToArgvW`, MinGW and `setargv`
 * wildcards, Cygwin quotes, globs and `@file`). ASCII letters and digits, space (the argument is
 * then quoted as a whole), and `.`, `:`, `_`, `/`, `#`, `$`, `+`, `-`, which none of them treats
 * specially.
 */
const CMD_PLAIN = /^[A-Za-z0-9 .:_/#$+-]*$/;

export function isCmdPlain(text: string): boolean {
  return CMD_PLAIN.test(text);
}

/** Whether a prompt may go on a command line cmd.exe reads as it is. */
export function fitsCmdLine(prompt: string, maxChars = MAX_CMD_PROMPT_CHARS): boolean {
  return isCmdPlain(prompt) && prompt.length <= maxChars;
}

/**
 * For a command line that cmd.exe reads: a plain prompt within MAX_CMD_PROMPT_CHARS stays on the line;
 * any other prompt goes to a file under the first temp root whose path is plain, and the line gets
 * a plain pointer to it (with `/` separators). With no such root the result is `refused`.
 */
export async function spillPromptForCmd(
  prompt: string,
  deps: PromptSpillDeps & {
    tempRoots?: string[];
    makeTempDir?: (root: string) => Promise<string>;
  } = {}
): Promise<PromptSpillResult> {
  if (fitsCmdLine(prompt, deps.maxChars)) return { prompt, spilled: false, cleanup: noopCleanup };
  const systemTemp = process.env.SystemRoot && join(process.env.SystemRoot, 'Temp');
  for (const root of deps.tempRoots ?? [tmpdir(), ...(systemTemp ? [systemTemp] : [])]) {
    const slashed = (path: string) => path.replaceAll('\\', '/');
    if (!isCmdPlain(slashed(join(root, `${TEMP_DIR_PREFIX}XXXXXX`, CONTEXT_FILE_NAME)))) continue;
    const spill = await spillLargePrompt(prompt, {
      ...deps,
      maxChars: -1,
      createTempDir: () => (deps.makeTempDir ?? ((at) => mkdtemp(join(at, TEMP_DIR_PREFIX))))(root),
      pointerMessage: (filePath) =>
        `The task description has been written to a file. Read the file at ${slashed(filePath)} ` +
        `and complete the task described in it.`,
    });
    if (spill.spilled) return spill;
  }
  return { prompt, spilled: false, cleanup: noopCleanup, refused: true };
}
