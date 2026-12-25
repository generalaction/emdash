export type ShellFamily = 'posix' | 'csh' | 'windows-cmd' | 'powershell' | 'wsl';

export type Command = {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
};

/**
 * A value no command line can carry: a NUL byte ends a C string, so no shell or program
 * receives it, and an unpaired UTF-16 surrogate has no UTF-8 encoding. Spawning the same
 * value as a direct argv fails as well, so refusing here never loses a launch that could
 * have worked.
 */
export class UnquotableShellArgumentError extends Error {
  override readonly name = 'UnquotableShellArgumentError';

  constructor(readonly family: ShellFamily) {
    super(`An argument contains a character that cannot be passed to a ${family} shell`);
  }
}

const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Quotes one argument so that the given shell family hands it to the program unchanged.
 *
 * - posix: single quotes, with `'` written `'\''`. `shell` names the resolved shell where it
 *   reads quotes differently: for `fish`, which reads `\\` and `\'` inside single quotes, `'`
 *   and those backslashes are written outside the quotes; for `zsh`, a word starting with `=`
 *   is quoted, since zsh expands `=word` to a command path. Every other shell, including one
 *   the resolver does not know, gets the plain POSIX form.
 * - csh (csh, tcsh): single-quoted runs with `'` and `\` between them; inside a run `!` is
 *   written `\!` and a newline `\` + newline, which csh reads as `!` and a newline.
 * - powershell: single quotes, doubling every character PowerShell accepts as a single
 *   quote (`'` and U+2018-U+201B); an argument that is exactly `--%` is refused.
 *
 * Throws {@link UnquotableShellArgumentError} for NUL and unpaired surrogates, and for csh
 * also for characters beyond the Basic Multilingual Plane; callers then use
 * {@link formatPosixTrampoline}.
 */
export type FormatCommandLineOptions = {
  /** Number of cmd.exe parses the command line will cross. */
  windowsCmdEscapePasses?: number;
};

export function quoteArg(
  value: string,
  family: ShellFamily,
  shell?: string,
  options?: FormatCommandLineOptions
): string {
  if (value.includes('\0') || UNPAIRED_SURROGATE.test(value)) {
    throw new UnquotableShellArgumentError(family);
  }
  switch (family) {
    case 'posix':
    case 'wsl':
      return quotePosixArg(value, shell);
    case 'csh':
      return quoteCshArg(value);
    case 'windows-cmd':
      return quoteCmdArg(value, options?.windowsCmdEscapePasses ?? 1);
    case 'powershell':
      return quotePowerShellArg(value);
  }
}

export function formatCommandLine(
  command: Pick<Command, 'command' | 'args'>,
  family: ShellFamily,
  shell?: string,
  options?: FormatCommandLineOptions
): string {
  const commandLine = [command.command, ...command.args]
    .map((value) => quoteArg(value, family, shell, options))
    .join(' ');
  return family === 'powershell' ? `& ${commandLine}` : commandLine;
}

/**
 * A command line that the supported login shells (the POSIX sh family, fish, csh, tcsh) all
 * read as the same fixed words, and that runs `posixLine` with `/bin/sh`. The POSIX line
 * travels inside a `printf` format: bytes that are inert in every one of those shells inside
 * single quotes, in a double-quoted `sh` word and in a `printf` format go as they are; the
 * rest (`'`, `\`, `!`, newline, `$`, backtick, `"`, characters beyond the Basic Multilingual
 * Plane) go as three-digit octal escapes, and `%` as `%%`. Ordinary text stays close to its
 * own length.
 */
export function formatPosixTrampoline(posixLine: string): string {
  let format = '';
  for (const character of posixLine) {
    if (character === '%') format += '%%';
    else if (TRAMPOLINE_ESCAPED.has(character) || character.length > 1) {
      for (const byte of new TextEncoder().encode(character)) {
        format += `\\${byte.toString(8).padStart(3, '0')}`;
      }
    } else format += character;
  }
  // `--`: a format starting with `-` is not an option. The `.` printed after the line keeps
  // its trailing newlines through the command substitution; exactly that `.` is removed again.
  return `exec /bin/sh -c '__emdash_line=$(printf -- "${format}"; printf .); eval "\${__emdash_line%.}"'`;
}

const TRAMPOLINE_ESCAPED = new Set(["'", '\\', '!', '\n', '$', '`', '"']);

/**
 * The largest single argument Linux accepts (`MAX_ARG_STRLEN`, 32 pages including the
 * terminating NUL). Other systems bound only the total; callers check against this where a
 * line becomes one argument.
 */
export const MAX_ARGUMENT_BYTES = 131_071;

export class CommandTooLongError extends Error {
  override readonly name = 'CommandTooLongError';

  constructor(readonly bytes: number) {
    super(
      `The command is ${bytes.toLocaleString('en-US')} bytes; a single command line can hold at ` +
        `most ${MAX_ARGUMENT_BYTES.toLocaleString('en-US')} bytes`
    );
  }
}

/** Throws {@link CommandTooLongError} when `line` cannot be passed as one argument. */
export function assertFitsOneArgument(line: string): void {
  const bytes = new TextEncoder().encode(line).byteLength;
  if (bytes > MAX_ARGUMENT_BYTES) throw new CommandTooLongError(bytes);
}

const PLAIN_ARGUMENT = /^[a-zA-Z0-9.,_:/@=+-]+$/u;
// No leading `=`: csh reads `=1` or `=-` as a directory-stack entry, and zsh expands `=word`.
const PLAIN_WITHOUT_LEADING_EQUALS = /^[a-zA-Z0-9.,_:/@+-][a-zA-Z0-9.,_:/@=+-]*$/u;

function quotePosixArg(value: string, shell: string | undefined): string {
  if (shell === 'fish') return quoteSingleQuotedRuns(value, (run) => `'${run}'`, false);
  if (value.length === 0) return "''";
  if ((shell === 'zsh' ? PLAIN_WITHOUT_LEADING_EQUALS : PLAIN_ARGUMENT).test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Single-quoted runs; `'` always, and `\` where fish would read it (before another `\` or at
 * the end of a run, where the closing quote follows), are written outside the quotes.
 */
function quoteSingleQuotedRuns(
  value: string,
  quoteRun: (run: string) => string,
  backslashAlwaysOutside: boolean
): string {
  if (value.length === 0) return "''";
  if (PLAIN_WITHOUT_LEADING_EQUALS.test(value)) return value;
  const characters = Array.from(value);
  let line = '';
  let run = '';
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    const next = characters[index + 1];
    const outside =
      character === "'" ||
      (character === '\\' &&
        (backslashAlwaysOutside || next === undefined || next === '\\' || next === "'"));
    if (outside) {
      if (run) line += quoteRun(run);
      run = '';
      line += `\\${character}`;
    } else {
      run += character;
    }
  }
  if (run) line += quoteRun(run);
  return line;
}

// csh lines carry characters of the Basic Multilingual Plane only.
const BEYOND_BMP = /[\u{10000}-\u{10FFFF}]/u;

function quoteCshArg(value: string): string {
  if (BEYOND_BMP.test(value)) throw new UnquotableShellArgumentError('csh');
  return quoteSingleQuotedRuns(
    value,
    (run) => `'${run.replaceAll('!', '\\!').replaceAll('\n', '\\\n')}'`,
    true
  );
}

/**
 * Quotes one argv value using the Windows CommandLineToArgvW rules, then protects cmd.exe
 * metacharacters for each parse the line will cross. Carets are kept outside quoted spans because
 * cmd.exe treats a caret inside double quotes as literal text. Percent and exclamation marks are
 * split out of quoted spans so expansion cannot change their value.
 */
function quoteCmdArg(value: string, passes: number): string {
  if (!Number.isInteger(passes) || passes < 1) {
    throw new RangeError('windowsCmdEscapePasses must be a positive integer');
  }
  if (value.includes('\r') || value.includes('\n')) {
    throw new UnquotableShellArgumentError('windows-cmd');
  }

  let line = escapeCmdMetacharacters(quoteWindowsArg(value), true);
  for (let pass = 1; pass < passes; pass += 1) line = escapeCmdMetacharacters(line, false);
  return line;
}

function quoteWindowsArg(value: string): string {
  if (value.length > 0 && !/[\s"]/.test(value)) return value;
  let line = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === '\\') {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      line += '\\'.repeat(backslashes * 2 + 1) + '"';
    } else {
      line += '\\'.repeat(backslashes) + character;
    }
    backslashes = 0;
  }
  return line + '\\'.repeat(backslashes * 2) + '"';
}

const CMD_METACHARACTERS = new Set(['^', '&', '|', '<', '>', '(', ')', '%', '!']);

function escapeCmdMetacharacters(line: string, firstPass: boolean): string {
  let escaped = '';
  let inQuotes = false;
  let hadEmbeddedQuote = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (firstPass && character === '\\') {
      let run = 1;
      while (line[index + run] === '\\') run += 1;
      const quoteIndex = index + run;
      if (line[quoteIndex] === '"') {
        const isFinalQuote = quoteIndex === line.length - 1;
        if (!isFinalQuote) {
          escaped += '\\'.repeat(run - 1);
          if (inQuotes) {
            escaped += '"';
            inQuotes = false;
          }
          escaped += '^"';
          hadEmbeddedQuote = true;
          index = quoteIndex;
          continue;
        }
        if (hadEmbeddedQuote) {
          escaped += '\\'.repeat(run) + '^"';
          index = quoteIndex;
          continue;
        }
      }
      escaped += '\\'.repeat(run);
      index += run - 1;
      continue;
    }
    if (character === '"') {
      if (!firstPass && isCaretEscaped(line, index)) {
        escaped += '^"';
        continue;
      }
      if (firstPass && hadEmbeddedQuote && index === line.length - 1) {
        escaped += '^"';
        continue;
      }
      if (!isCaretEscaped(line, index)) inQuotes = !inQuotes;
      escaped += character;
      continue;
    }
    if (!CMD_METACHARACTERS.has(character)) {
      escaped += character;
      continue;
    }
    if (inQuotes && character !== '%' && character !== '!') {
      // Operators and carets are literal inside a quoted cmd word.
      escaped += character;
      continue;
    }
    if (inQuotes) {
      let trailingBackslashes = 0;
      for (
        let cursor = escaped.length - 1;
        cursor >= 0 && escaped[cursor] === '\\';
        cursor -= 1
      ) {
        trailingBackslashes += 1;
      }
      if (trailingBackslashes > 0) {
        escaped = escaped.slice(0, -trailingBackslashes);
        escaped += '\\'.repeat(trailingBackslashes * 2);
      }
      escaped += '"';
    }
    escaped += `^${character}`;
    if (inQuotes) escaped += '"';
  }
  return escaped;
}

function isCaretEscaped(line: string, index: number): boolean {
  let carets = 0;
  for (let cursor = index - 1; cursor >= 0 && line[cursor] === '^'; cursor -= 1) carets += 1;
  return carets % 2 === 1;
}

function quotePowerShellArg(value: string): string {
  // PowerShell drops a native-command argument that is exactly `--%`, quoted or not.
  if (value === '--%') throw new UnquotableShellArgumentError('powershell');
  if (value.length === 0) return "''";
  // `~` (home), `--%` (stop parsing), `@` (splat), `#` (comment) and the globs `*` and `?`
  // are special when bare.
  if (
    !/[\s'`"$;&|<>(){}[\],@#~%*?\u2018-\u201b]/u.test(value) &&
    !(value.startsWith('-') && /[.:]/u.test(value))
  )
    return value;
  return `'${value.replace(/['\u2018-\u201b]/gu, (quote) => quote + quote)}'`;
}
