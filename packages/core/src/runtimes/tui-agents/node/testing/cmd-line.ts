/**
 * A small model of what happens to a `cmd.exe /d /s /c` line on its way to a program, for tests:
 * cmd.exe's line end, percent expansion, quotes, carets and command operators; the second parse a
 * `.cmd` wrapper gives `%*`; the arguments the program reads (`CommandLineToArgvW` rules); and the
 * splitting a `%1`-style batch wrapper does. It models what the tests need, not all of cmd.exe, and
 * shares nothing with the code under test.
 */
export type CmdLaunch = {
  /** The command texts cmd.exe runs, split at `&`, `&&`, `|`, `||`, `<`, `>`. */
  commands: string[];
  /** The arguments the last command's program reads, after its program name. */
  argv: string[];
  /** The arguments a `%1`-style batch wrapper sees (quotes kept), after its program name. */
  batchArgs: string[];
};

export function simulateCmdLaunch(
  rawArguments: string,
  env: Record<string, string>,
  options: { wrapper: boolean }
): CmdLaunch {
  let line = rawArguments.replace(/^(?:\/e:ON )?(?:\/v:OFF )?\/d (?:\/s )?\/[ck] /i, '');
  // `/s`: a leading quote and the last quote of the line are removed.
  if (line.startsWith('"')) {
    const last = line.lastIndexOf('"');
    line = line.slice(1, last) + line.slice(last + 1);
  }
  line = line.split('\n')[0]!.replaceAll('\r', '');
  const commands = parseOperators(expandPercents(line, env));
  let tail = afterProgram(commands.at(-1) ?? '');
  if (options.wrapper) {
    // The wrapper's own line `"<node>" "<script>" %*`: `%*` is the text above, parsed again.
    const again = parseOperators(tail);
    commands.push(...again.slice(1));
    tail = again[0] ?? '';
  }
  return { commands, argv: commandLineToArgv(tail), batchArgs: batchSplit(tail) };
}

function expandPercents(text: string, env: Record<string, string>): string {
  const lookup = new Map(Object.entries(env).map(([key, value]) => [key.toLowerCase(), value]));
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const end = text[index] === '%' ? text.indexOf('%', index + 1) : -1;
    const value = end > index ? lookup.get(text.slice(index + 1, end).toLowerCase()) : undefined;
    if (value === undefined) {
      out += text[index];
      continue;
    }
    out += value;
    index = end;
  }
  return out;
}

function parseOperators(text: string): string[] {
  const commands: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === '"') {
      quoted = !quoted;
      current += character;
    } else if (!quoted && character === '^') {
      current += text[(index += 1)] ?? '';
    } else if (!quoted && '&|<>'.includes(character)) {
      commands.push(current);
      current = '';
      while (text[index + 1] === character) index += 1;
    } else {
      current += character;
    }
  }
  commands.push(current);
  return commands;
}

/** The text after the command's program name (quoted or bare). */
function afterProgram(command: string): string {
  const text = command.trimStart();
  const end = text.startsWith('"') ? text.indexOf('"', 1) + 1 : text.search(/\s|$/);
  return text.slice(end).trimStart();
}

/** `CommandLineToArgvW` rules for the arguments after the program name. */
function commandLineToArgv(text: string): string[] {
  const args: string[] = [];
  let current = '';
  let inArg = false;
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === '\\') {
      let slashes = 0;
      while (text[index] === '\\') {
        slashes += 1;
        index += 1;
      }
      if (text[index] === '"') {
        current += '\\'.repeat(Math.floor(slashes / 2));
        if (slashes % 2 === 1) current += '"';
        else quoted = !quoted;
      } else {
        current += '\\'.repeat(slashes);
        index -= 1;
      }
      inArg = true;
    } else if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
      inArg = true;
    } else if (!quoted && (character === ' ' || character === '\t')) {
      if (inArg) args.push(current);
      current = '';
      inArg = false;
    } else {
      current += character;
      inArg = true;
    }
  }
  if (inArg) args.push(current);
  return args;
}

/** A `%1`-style batch wrapper's arguments: split at space, tab, `,`, `;`, `=` outside quotes. */
function batchSplit(text: string): string[] {
  const args: string[] = [];
  let current = '';
  let quoted = false;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    if (!quoted && ' \t,;='.includes(character)) {
      if (current) args.push(current);
      current = '';
    } else {
      current += character;
    }
  }
  if (current) args.push(current);
  return args;
}

/**
 * Whether `value` reaches a program through `launch` exactly: as its last argument, through a
 * `%1`-style wrapper as its last argument once its quotes are removed (`%~1`), never as an
 * unquoted word holding wildcard characters (MinGW, `setargv` and Cygwin expand those), and with
 * no command beyond `expectedCommands`.
 */
export function deliversExactly(
  launch: CmdLaunch,
  value: string,
  expectedCommands: number
): boolean {
  const batchLast = launch.batchArgs.at(-1) ?? '';
  const quoted = batchLast.startsWith('"') && batchLast.endsWith('"') && batchLast.length > 1;
  return (
    launch.commands.length === expectedCommands &&
    launch.argv.at(-1) === value &&
    (quoted ? batchLast.slice(1, -1) : batchLast) === value &&
    (quoted || !/[*?[\]{}]/.test(batchLast))
  );
}
