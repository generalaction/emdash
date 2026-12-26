import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { resolveLocalPtySpawn, type ResolvedPtyShellProfile } from './local-spawn';

// Law: a PowerShell shell setup changes nothing about how a batch file starts. cmd.exe gets the
// same command line as without a setup, whatever the arguments. The expectation is the launch
// without a setup; what PowerShell does to the script is modelled here from its documented rules.

const TIMEOUT = Math.max(15_000, (fc.readConfigureGlobal().numRuns ?? 100) * 2);

const CMD = 'C:\\Windows\\System32\\cmd.exe';
const SETUP = "$env:READY = '1'";
const profile: ResolvedPtyShellProfile = {
  id: 'powershell',
  resolvedShellId: 'powershell',
  resolvedFromSystem: false,
  executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  family: 'powershell',
  interactiveArgs: [],
  commandArgs: ['-NoProfile', '-Command'],
};

const batchFileArb = fc.constantFrom(
  'C:\\npm\\agent.cmd',
  'C:\\Program Files (x86)\\a & b\\agent.CMD',
  "C:\\it's 100% ^mine\\agent.bat"
);
const pieces = fc.constantFrom(
  ...['a', 'Z', '7', ' ', '\t', '^', '%', '%PATH%', '!', '"', '\\', '\\"', '&', '|', '<', '>'],
  ...['(', ')', "'", '`', '$', '$env:Path', ';', ',', '=', '{', '}', '--%', '\u0001', '\u001b'],
  ...['\u2018', '\u2019', '\u201b', '\u201c', '\u201d', '\u00a0', '\u3000', 'é', '🎉']
);
const argArb = fc.array(pieces, { maxLength: 10 }).map((parts) => parts.join(''));

function invocationFor(command: string, args: string[], setup: boolean) {
  return resolveLocalPtySpawn({
    platform: 'win32',
    env: { ComSpec: CMD },
    intent: {
      kind: 'run-command',
      cwd: 'C:\\work',
      command: { kind: 'argv', command, args },
      ...(setup ? { shellSetup: SETUP, shellProfile: profile } : {}),
    },
    fileExists: (candidate) => candidate === command,
  }).invocation;
}

/** The words of one PowerShell command: bare words and single-quoted strings. */
function powerShellWords(line: string): string[] {
  const words = line.matchAll(/'((?:[^'\u2018-\u201b]|['\u2018-\u201b]{2})*)'|([^\s']+)/gu);
  return [...words].map(([, quoted, bare]) =>
    quoted === undefined ? bare! : quoted.replace(/(['\u2018-\u201b])\1/gu, '$1')
  );
}

/** The command line `Legacy` argument passing builds: quotes go around a word, never inside. */
function legacyCommandLine(words: string[]): string {
  return words
    .map((word) => {
      let quotes = 0;
      let spaced = false;
      for (let index = 0; index < word.length; index += 1) {
        if (word[index] === '"' && word[index - 1] !== '\\') quotes += 1;
        else if (/\s/u.test(word[index]!) && quotes % 2 === 0) spaced = true;
      }
      return spaced ? `"${word}${word.endsWith('\\') ? '\\' : ''}"` : word;
    })
    .join(' ');
}

describe('batch files after a PowerShell setup (property)', () => {
  it(
    'gives cmd.exe the command line of a launch without a setup',
    () => {
      fc.assert(
        fc.property(batchFileArb, fc.array(argArb, { maxLength: 4 }), (command, args) => {
          const direct = invocationFor(command, args, false);
          const wrapped = invocationFor(command, args, true);
          if (direct.kind !== 'windows-command-line') throw new Error('expected a cmd.exe line');
          if (wrapped.kind !== 'argv') throw new Error('expected a PowerShell argv');

          const lines = wrapped.argv.at(-1)!.split('\n');
          expect(lines.slice(0, 3)).toEqual([
            SETUP,
            'if ($?) {',
            "$PSNativeCommandArgumentPassing = 'Legacy'",
          ]);
          expect(lines.slice(4)).toEqual(['}']);
          const [call, executable, ...words] = powerShellWords(lines[3]!);
          expect([call, executable]).toEqual(['&', CMD]);
          // Without arguments the line holds one more space, before the closing quote.
          const expected =
            args.length === 0 ? direct.rawArguments.replace(/"$/, ' "') : direct.rawArguments;
          expect(legacyCommandLine(words)).toBe(expected);
        })
      );
    },
    TIMEOUT
  );

  it('refuses line breaks, as a launch without a setup does', () => {
    for (const value of ['a\nb', 'a\rb']) {
      for (const setup of [false, true]) {
        expect(() => invocationFor('C:\\npm\\agent.cmd', [value], setup)).toThrow(
          'Windows cmd arguments cannot contain carriage returns or line feeds'
        );
      }
    }
  });
});
