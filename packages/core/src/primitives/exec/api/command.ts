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

  constructor(
    readonly family: ShellFamily,
    message?: string
  ) {
    super(message ?? `An argument contains a character that cannot be passed to a ${family} shell`);
  }
}

const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isUnspawnable(value: string): boolean {
  return value.includes('\0') || UNPAIRED_SURROGATE.test(value);
}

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
 * - powershell: bare when only plain ASCII characters, otherwise single quotes, doubling every
 *   character PowerShell accepts as a single quote (`'` and U+2018-U+201B); an argument that is
 *   exactly `--%` is refused.
 *
 * Throws {@link UnquotableShellArgumentError} for NUL and unpaired surrogates, and for csh
 * also for characters beyond the Basic Multilingual Plane; callers then use
 * {@link formatPosixTrampoline}.
 */
export function quoteArg(value: string, family: ShellFamily, shell?: string): string {
  if (isUnspawnable(value)) {
    throw new UnquotableShellArgumentError(family);
  }
  switch (family) {
    case 'posix':
    case 'wsl':
      return quotePosixArg(value, shell);
    case 'csh':
      return quoteCshArg(value);
    case 'windows-cmd':
      return quoteCmdArg(value);
    case 'powershell':
      return quotePowerShellArg(value);
  }
}

// What at least one of cmd.exe, PowerShell and Git Bash does not keep between ASCII double quotes:
// the characters they expand, the typographic double quotes PowerShell reads as `"`, control
// characters and line separators, and the backslashes Git Bash drops, which are the first of a pair
// and one right before the closing quote.
const CHANGED_IN_WINDOWS_DOUBLE_QUOTES = /[$`%!"\u201c-\u201e\p{Cc}\u2028\u2029]|\\\\|\\$/u;

/**
 * Whether `"value"` means exactly `value` in cmd.exe, PowerShell and Git Bash alike, for commands
 * a Windows user pastes into a shell of their choice. Other values need `quoteArg` for one shell.
 */
export function canDoubleQuoteInWindowsShells(value: string): boolean {
  return !CHANGED_IN_WINDOWS_DOUBLE_QUOTES.test(value) && !UNPAIRED_SURROGATE.test(value);
}

export function formatWindowsBatchCommandLine(command: Pick<Command, 'command' | 'args'>): string {
  if (command.command.includes('"') || command.command.endsWith('\\')) {
    throw new UnquotableShellArgumentError('windows-cmd');
  }
  assertWindowsCmdLine(command.command);
  const executable = `"${command.command.replaceAll('%', '%%cd:~,%')}"`;
  const hasPercent = command.args.some((value) => value.includes('%'));
  return [executable, ...command.args.map((value) => quoteWindowsBatchArg(value, hasPercent))].join(
    ' '
  );
}

/**
 * Formats a batch file and arguments for a PowerShell script. PowerShell hands a batch file its
 * arguments without the quoting cmd.exe needs, so the script starts cmd.exe itself, with the same
 * line a launch without PowerShell uses.
 *
 * In `Legacy` mode, the only one Windows PowerShell has, PowerShell puts double quotes around an
 * argument that has a space outside double quotes and changes nothing inside it. The space after
 * the quoted batch file is always one, so the added pair is the outer pair `cmd.exe /c` removes.
 */
export function formatPowerShellBatchCommandLine(
  command: Pick<Command, 'command' | 'args'>,
  cmdExecutable: string
): string {
  const line = formatWindowsBatchCommandLine(command);
  const spaced = command.args.length === 0 ? `${line} ` : line;
  return [
    "$PSNativeCommandArgumentPassing = 'Legacy'",
    `& ${quotePowerShellString(cmdExecutable)} /e:ON /v:OFF /d /c ${quotePowerShellString(spaced)}`,
  ].join('\n');
}

/**
 * Formats a native executable and arguments for a PowerShell script, which ends with the
 * executable's exit code when it fails, or with 1 when it does not start.
 *
 * In `Legacy` mode, the only one Windows PowerShell has, PowerShell drops empty arguments, does not
 * escape double quotes, and counts escaped ones when it decides whether to add its own. After an
 * argument that is exactly `--%`, quoted or not, it only expands `%NAME%`, so the whole line the
 * executable reads follows as one string.
 */
export function formatPowerShellNativeCommandLine(
  command: Pick<Command, 'command' | 'args'>
): string {
  if ([command.command, ...command.args].some(isUnspawnable)) {
    throw new UnquotableShellArgumentError('powershell');
  }
  const words = ['&', quotePowerShellString(command.command)];
  if (command.args.length > 0) {
    words.push("'--%'", quotePowerShellString(command.args.map(quoteVerbatimArg).join(' ')));
  }
  return [
    "$PSNativeCommandArgumentPassing = 'Legacy'",
    '$LASTEXITCODE = 1',
    words.join(' '),
    'if (!$?) { exit $LASTEXITCODE }',
  ].join('\n');
}

/** Formats a native executable and arguments for a cmd shell setup. */
export function formatWindowsCmdSetupCommandLine(
  command: Pick<Command, 'command' | 'args'>
): string {
  assertWindowsCmdLine(command.command);
  if (command.command.includes('"')) {
    throw new UnquotableShellArgumentError('windows-cmd');
  }
  const executable = `"${command.command.replaceAll('%', '%%cd:~,%')}"`;
  return [executable, ...command.args.map(quoteCmdArg)].join(' ');
}

export function formatCommandLine(
  command: Pick<Command, 'command' | 'args'>,
  family: ShellFamily,
  shell?: string
): string {
  const commandLine = [command.command, ...command.args]
    .map((value) => quoteArg(value, family, shell))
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

function quoteCmdArg(value: string): string {
  assertWindowsCmdLine(value);
  return quoteWindowsArg(value)
    .replaceAll('%', '%%cd:~,%')
    .replace(/[\^&|<>()!"]/g, (character) => `^${character}`);
}

/** Each `%` stands between quoted parts: a name with a quote in it is no variable's. */
function quoteVerbatimArg(value: string): string {
  if (!value.includes('%')) return quoteWindowsArg(value);
  return value.split('%').map(doubleQuoteWindowsArg).join('%');
}

function quoteWindowsArg(value: string): string {
  return value.length > 0 && !/[\s"]/u.test(value) ? value : doubleQuoteWindowsArg(value);
}

/** `value` in double quotes, escaped the way Windows programs split their command line. */
function doubleQuoteWindowsArg(value: string): string {
  let line = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === '\\') {
      backslashes += 1;
      continue;
    }
    if (character === '"') line += '\\'.repeat(backslashes * 2 + 1) + '"';
    else line += '\\'.repeat(backslashes) + character;
    backslashes = 0;
  }
  return line + '\\'.repeat(backslashes * 2) + '"';
}

/**
 * Quotes one argument for a batch file, following Rust 1.86's append_bat_arg. The shims npm, pnpm
 * and Yarn write pass every argument on unchanged.
 *
 * A batch file that starts its target with `call` has cmd.exe read the arguments once more, which
 * doubles `^` and drops `%` or the text up to the next `%` or `:`. No quoting is right for every
 * batch file, so `^` and `%` can change there; prompts with either character go to a file instead.
 * What that second reading must not do is put other text in place of `%1`, `%*` or `%NAME%`, or
 * drop a single quote of a pair, which would end the quoting of what follows. So once a line holds
 * a `%`, all its arguments are quoted, and a character that could continue a `%` after another `%`
 * or a `:` stands outside the quotes: `"%"1"0"` is `%10`.
 */
function quoteWindowsBatchArg(value: string, lineHasPercent: boolean): string {
  assertWindowsCmdLine(value);
  let quote = lineHasPercent || value.length === 0 || value.endsWith('\\');
  for (const character of value) {
    const code = character.charCodeAt(0);
    const safe =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      '#$*+-./:?@\\_'.includes(character);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code < 0x80 && !safe)) quote = true;
  }

  let result = quote ? '"' : '';
  let backslashes = 0;
  let splitNext = false;
  for (const character of value) {
    if (character === '"') result += '\\'.repeat(backslashes) + '""';
    else if (character === '%') result += '%%cd:~,%';
    else if (splitNext && /[\w*~]/.test(character)) result += `"${character}"`;
    else result += character;
    backslashes = character === '\\' ? backslashes + 1 : 0;
    splitNext = lineHasPercent && (character === '%' || character === ':');
  }
  if (quote) result += '\\'.repeat(backslashes) + '"';
  return result;
}

function assertWindowsCmdLine(value: string): void {
  if (isUnspawnable(value)) {
    throw new UnquotableShellArgumentError('windows-cmd');
  }
  if (value.includes('\r') || value.includes('\n')) {
    throw new UnquotableShellArgumentError(
      'windows-cmd',
      'Windows cmd arguments cannot contain carriage returns or line feeds'
    );
  }
}

// A word starting with `-` and holding a `.` or `:` is not plain: PowerShell passes a bare `-a.b`
// on as the two arguments `-a` and `.b`, and after a bare `--` also `-a:b` as `-a:` and `b`.
const PLAIN_POWERSHELL_ARGUMENT = /^(?!-.*[.:])[a-zA-Z0-9._:/\\=+!-]+$/u;
// Every character PowerShell reads as a single quote; a doubled one stands for itself.
const POWERSHELL_SINGLE_QUOTES = /['\u2018-\u201b]/gu;

function quotePowerShellArg(value: string): string {
  // PowerShell drops a native-command argument that is exactly `--%`, quoted or not. Spellings
  // with other dashes (U+2013-U+2015) are ordinary arguments.
  if (value === '--%') throw new UnquotableShellArgumentError('powershell');
  // PowerShell also reads typographic quotes, dashes and spaces as syntax, so only known ASCII
  // characters stay bare.
  if (PLAIN_POWERSHELL_ARGUMENT.test(value)) return value;
  return quotePowerShellString(value);
}

/** A PowerShell string literal for `value`, for use inside a script; always quoted. */
export function quotePowerShellString(value: string): string {
  return `'${value.replace(POWERSHELL_SINGLE_QUOTES, (quote) => quote + quote)}'`;
}
