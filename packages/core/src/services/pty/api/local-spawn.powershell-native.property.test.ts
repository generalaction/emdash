import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { resolveLocalPtySpawn, type ResolvedPtyShellProfile } from './local-spawn';

// Law: a native executable started after a PowerShell shell setup receives exactly its arguments.
// How PowerShell passes the text after `--%` on, and how Windows programs split their command
// line, is modelled here from their documented rules.

const TIMEOUT = Math.max(15_000, (fc.readConfigureGlobal().numRuns ?? 100) * 2);

const SETUP = "$env:READY = '1'";
const VARIABLES: Record<string, string> = { PATH: 'C:\\x y;"z"', A: 'alpha', ' ': 'space' };
const profile: ResolvedPtyShellProfile = {
  id: 'powershell',
  resolvedShellId: 'powershell',
  resolvedFromSystem: false,
  executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  family: 'powershell',
  interactiveArgs: [],
  commandArgs: ['-NoProfile', '-Command'],
};

const executableArb = fc.constantFrom(
  'C:\\tools\\agent.exe',
  'C:\\Program Files (x86)\\a & b\\agent.EXE',
  "C:\\it's \u2019 100% $mine\\agent.com"
);
const pieces = fc.constantFrom(
  ...['a', 'A', '7', ' ', '\t', '\n', '\r', '"', '""', '\\', '\\\\', '\\"', "'", '`', '$', '$x'],
  ...['$(1)', ';', '|', '&', '(', ')', '{', '}', '@', '#', '<', '>', '^', ',', '=', ':', '.'],
  ...['%', '%%', '%PATH%', '%a%', '-', '--', '--%', '\u0001', '\u0085', '\u00a0', '\u3000'],
  ...['\u2018', '\u2019', '\u201a', '\u201b', '\u201c', '\u201d', '\u201e', '\u2013', 'é', '🎉']
);
const argArb = fc.oneof(
  { weight: 9, arbitrary: fc.array(pieces, { maxLength: 10 }).map((parts) => parts.join('')) },
  { weight: 1, arbitrary: fc.constantFrom('', '--%', '--', '-a.b', '-a:b', '\\', '"', '%') }
);

/** The strings of a PowerShell command made of `&` and single-quoted literals. */
function powerShellStrings(line: string): string[] {
  expect(line).toMatch(/^&(?: '(?:[^'\u2018-\u201b]|['\u2018-\u201b]{2})*')+$/u);
  const literals = line.matchAll(/'((?:[^'\u2018-\u201b]|['\u2018-\u201b]{2})*)'/gu);
  return [...literals].map(([, text]) => text!.replace(/(['\u2018-\u201b])\1/gu, '$1'));
}

/** `ExpandEnvironmentStrings`: an unknown name stays, and its closing `%` may open the next. */
function expandVariables(line: string): string {
  let result = '';
  let rest = line;
  for (;;) {
    const open = rest.indexOf('%');
    const close = open < 0 ? -1 : rest.indexOf('%', open + 1);
    if (close < 0) return result + rest;
    const value = VARIABLES[rest.slice(open + 1, close).toUpperCase()];
    result += value === undefined ? rest.slice(0, close) : rest.slice(0, open) + value;
    rest = rest.slice(value === undefined ? close : close + 1);
  }
}

/** The arguments a Windows program reads from its command line. */
function programArguments(line: string): string[] {
  const args: string[] = [];
  let current: string | undefined;
  let quoted = false;
  for (let index = 0; index < line.length;) {
    const [run, backslashes, quote] = /^(\\*)("?)/.exec(line.slice(index))!;
    if (quote) {
      current = (current ?? '') + '\\'.repeat(Math.floor(backslashes!.length / 2));
      index += run.length;
      if (backslashes!.length % 2 === 1) current += '"';
      else if (quoted && line[index] === '"') {
        current += '"';
        index += 1;
      } else quoted = !quoted;
    } else if (backslashes) {
      current = (current ?? '') + backslashes;
      index += run.length;
    } else {
      const character = line[index]!;
      index += 1;
      if (quoted || (character !== ' ' && character !== '\t')) {
        current = (current ?? '') + character;
      } else if (current !== undefined) {
        args.push(current);
        current = undefined;
      }
    }
  }
  return current === undefined ? args : [...args, current];
}

describe('native executables after a PowerShell setup (property)', () => {
  it(
    'receive exactly their arguments',
    () => {
      fc.assert(
        fc.property(executableArb, fc.array(argArb, { maxLength: 4 }), (command, args) => {
          const { invocation } = resolveLocalPtySpawn({
            platform: 'win32',
            env: {},
            intent: {
              kind: 'run-command',
              cwd: 'C:\\work',
              command: { kind: 'argv', command, args },
              shellSetup: SETUP,
              shellProfile: profile,
            },
            fileExists: (candidate) => candidate === command,
          });
          if (invocation.kind !== 'argv') throw new Error('expected a PowerShell argv');

          const script = invocation.argv.at(-1)!;
          const before = `${SETUP}\nif ($?) {\n$PSNativeCommandArgumentPassing = 'Legacy'\n$LASTEXITCODE = 1\n`;
          const after = '\nif (!$?) { exit $LASTEXITCODE }\n}';
          expect(script.startsWith(before)).toBe(true);
          expect(script.endsWith(after)).toBe(true);
          const [executable, marker, ...line] = powerShellStrings(
            script.slice(before.length, -after.length)
          );
          expect(executable).toBe(command);
          expect(marker).toBe(args.length > 0 ? '--%' : undefined);
          expect(line).toHaveLength(args.length > 0 ? 1 : 0);
          expect(programArguments(expandVariables(line[0] ?? ''))).toEqual(args);
        })
      );
    },
    TIMEOUT
  );
});
