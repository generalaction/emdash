import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CommandTooLongError, formatCommandLine } from '#primitives/exec/api';
import { readCshWords } from '#primitives/exec/testing/csh-words';
import { resolveLocalPtySpawn, type ResolvedPtyShellProfile } from './local-spawn';

// A launch with a shell setup runs the setup and then exactly the requested argv, through the
// profile's own shell: for sh, bash, zsh and dash, for fish, and for csh/tcsh, where values
// beyond the Basic Multilingual Plane go through /bin/sh. Shells run where installed; the csh
// lines are also read by the reference csh reader, so they are checked on hosts without csh.

const home = mkdtempSync(join(tmpdir(), 'local-spawn-shells-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

// The shells are POSIX programs: they run on POSIX hosts only.
function locate(name: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  return found.status === 0 && found.stdout.trim() ? found.stdout.trim() : undefined;
}

// Every kind of character the quoting has to carry, including what one shell reads in quotes
// and another does not.
const VALUES = [
  'plain',
  '',
  "it's",
  'a\\',
  'C:\\Users\\x\\',
  'back\\\\slash',
  "\\'mixed'\\",
  'two\nlines',
  'bang! !! !$',
  '$HOME `id` $(id)',
  '=sh',
  '=1',
  '~',
  '* ?',
  'tab\there',
  'é ’',
];
const BEYOND_BMP = ['emoji 😀', '\u{10FFFF}'];

type Case = { name: string; family: 'posix' | 'csh'; setup: string; cshArgs?: string[] };
const CASES: Case[] = [
  { name: 'sh', family: 'posix', setup: 'export EMDASH_SETUP=ran' },
  { name: 'bash', family: 'posix', setup: 'export EMDASH_SETUP=ran' },
  { name: 'zsh', family: 'posix', setup: 'export EMDASH_SETUP=ran' },
  { name: 'dash', family: 'posix', setup: 'export EMDASH_SETUP=ran' },
  { name: 'fish', family: 'posix', setup: 'set -gx EMDASH_SETUP ran' },
  { name: 'tcsh', family: 'csh', setup: 'setenv EMDASH_SETUP ran' },
];

function profile(name: string, family: 'posix' | 'csh', executable: string, interactive: string[]) {
  return {
    id: name,
    resolvedShellId: name,
    resolvedFromSystem: false,
    executable,
    family,
    interactiveArgs: interactive,
    commandArgs: ['-c'],
  } satisfies ResolvedPtyShellProfile;
}

/** Runs the resolved argv invocation and returns what it printed as NUL-separated words. */
function run(spawn: ReturnType<typeof resolveLocalPtySpawn>): string[] {
  const { invocation } = spawn;
  if (invocation.kind !== 'argv') throw new Error('expected an argv invocation');
  const out = spawnSync(invocation.executable, invocation.argv, {
    encoding: 'utf8',
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8' },
  });
  expect(out.stderr).toBe('');
  return out.stdout.split('\0').slice(0, -1);
}

// A program that prints the setup's mark and then its own arguments.
const PRINTER = ['/bin/sh', '-c', 'printf "%s\\0" "$EMDASH_SETUP" "$@"', 'printer'];

describe('resolveLocalPtySpawn with a shell setup, through real shells', () => {
  for (const { name, family, setup } of CASES) {
    const path = locate(name);
    describe.skipIf(!path)(name, () => {
      const values = [...VALUES, ...BEYOND_BMP];

      it('runs the setup, then the command with every argument unchanged', () => {
        const spawn = resolveLocalPtySpawn({
          intent: {
            kind: 'run-command',
            cwd: home,
            command: { kind: 'argv', command: PRINTER[0]!, args: [...PRINTER.slice(1), ...values] },
            shellSetup: setup,
            shellProfile: profile(name, family, path!, []),
          },
          platform: 'linux',
          env: { PATH: process.env.PATH ?? '/usr/bin', HOME: home },
        });
        expect(run(spawn)).toEqual(['ran', ...values]);
      });

      it('runs the setup, then re-enters the shell with its arguments unchanged', () => {
        // The "interactive" arguments make the re-entered shell print what it received.
        const script =
          family === 'csh'
            ? 'printf "%s\\0" $EMDASH_SETUP $argv:q'
            : name === 'fish'
              ? 'printf "%s\\0" $EMDASH_SETUP $argv'
              : 'printf "%s\\0" "$EMDASH_SETUP" "$@"';
        const args = family === 'csh' || name === 'fish' ? ['-c', script] : ['-c', script, name];
        // csh's `$argv:q` drops an empty word when printing it; the empty word in the csh line
        // itself is checked by the reader below.
        const bmpOnly = family === 'csh' ? VALUES.filter((value) => value !== '') : VALUES;
        const spawn = resolveLocalPtySpawn({
          intent: {
            kind: 'interactive-shell',
            cwd: home,
            shellSetup: setup,
            shellProfile: profile(name, family, path!, [...args, ...bmpOnly]),
          },
          platform: 'linux',
          env: { PATH: process.env.PATH ?? '/usr/bin', HOME: home },
        });
        expect(run(spawn)).toEqual(['ran', ...bmpOnly]);
      });
    });
  }
});

describe('resolveLocalPtySpawn with a shell setup of any shape, through sh shells', () => {
  const SETUPS = [
    'export EMDASH_SETUP=ran;',
    'export EMDASH_SETUP=ran # the setup',
    'export EMDASH_SETUP=ran   ',
    'true\nexport EMDASH_SETUP=ran\n',
    'export EMDASH_SETUP=ran\n# done',
  ];
  const env = { PATH: process.env.PATH ?? '/usr/bin', HOME: home };

  for (const name of ['sh', 'bash', 'zsh', 'dash']) {
    const path = locate(name);
    describe.skipIf(!path)(name, () => {
      it.each(SETUPS)('runs the command after the setup %j', (setup) => {
        const command = resolveLocalPtySpawn({
          intent: {
            kind: 'run-command',
            cwd: home,
            command: { kind: 'argv', command: PRINTER[0]!, args: [...PRINTER.slice(1), 'arg'] },
            shellSetup: setup,
            shellProfile: profile(name, 'posix', path!, []),
          },
          platform: 'linux',
          env,
        });
        expect(run(command)).toEqual(['ran', 'arg']);

        const shell = resolveLocalPtySpawn({
          intent: {
            kind: 'interactive-shell',
            cwd: home,
            shellSetup: setup,
            shellProfile: profile(name, 'posix', path!, ['-c', PRINTER[2]!, name, 'arg']),
          },
          platform: 'linux',
          env,
        });
        expect(run(shell)).toEqual(['ran', 'arg']);
      });

      it('still skips the command and fails when the setup fails', () => {
        const { invocation } = resolveLocalPtySpawn({
          intent: {
            kind: 'run-command',
            cwd: home,
            command: { kind: 'argv', command: PRINTER[0]!, args: PRINTER.slice(1) },
            shellSetup: 'false;',
            shellProfile: profile(name, 'posix', path!, []),
          },
          platform: 'linux',
          env,
        });
        if (invocation.kind !== 'argv') throw new Error('expected an argv invocation');
        const out = spawnSync(invocation.executable, invocation.argv, { encoding: 'utf8', env });
        expect(out.stdout).toBe('');
        expect(out.status).toBe(1);
      });
    });
  }
});

describe('resolveLocalPtySpawn for csh, read by the reference csh reader', () => {
  const TCSH = '/usr/bin/tcsh';

  function lineAfterSetup(spawn: ReturnType<typeof resolveLocalPtySpawn>): string {
    const { invocation } = spawn;
    if (invocation.kind !== 'argv') throw new Error('expected an argv invocation');
    const line = invocation.argv.at(-1)!;
    expect(line.startsWith('true && ')).toBe(true);
    return line.slice('true && '.length);
  }

  /** What the /bin/sh trampoline would run, decoded by /bin/sh instead of run. */
  function decoded(trampolineInner: string): string {
    const out = spawnSync('/bin/sh', ['-c', trampolineInner.replace('eval "', `printf '%s' "`)], {
      encoding: 'utf8',
    });
    expect(out.stderr).toBe('');
    return out.stdout;
  }

  it('writes the command as plain csh words', () => {
    const spawn = resolveLocalPtySpawn({
      intent: {
        kind: 'run-command',
        cwd: home,
        command: { kind: 'argv', command: 'printf', args: ['%s\\0', ...VALUES] },
        shellSetup: 'true',
        shellProfile: profile('tcsh', 'csh', TCSH, []),
      },
      platform: 'linux',
      env: { PATH: '/usr/bin' },
    });
    expect(readCshWords(lineAfterSetup(spawn))).toEqual(['printf', '%s\\0', ...VALUES]);
  });

  // Decoding the trampoline needs /bin/sh.
  it.skipIf(process.platform === 'win32')(
    'runs a command with characters beyond the BMP through /bin/sh',
    () => {
      const args = ['%s\\0', ...VALUES, ...BEYOND_BMP];
      const spawn = resolveLocalPtySpawn({
        intent: {
          kind: 'run-command',
          cwd: home,
          command: { kind: 'argv', command: 'printf', args },
          shellSetup: 'true',
          shellProfile: profile('tcsh', 'csh', TCSH, []),
        },
        platform: 'linux',
        env: { PATH: '/usr/bin' },
      });
      const [exec, sh, dashC, inner] = readCshWords(lineAfterSetup(spawn));
      expect([exec, sh, dashC]).toEqual(['exec', '/bin/sh', '-c']);
      expect(decoded(inner!)).toBe(
        `exec ${formatCommandLine({ command: 'printf', args }, 'posix')}`
      );
    }
  );

  it.skipIf(process.platform === 'win32')(
    're-enters the shell once, through /bin/sh when an argument is beyond the BMP',
    () => {
      const interactive = ['-i', 'emoji 😀', "it's"];
      const spawn = resolveLocalPtySpawn({
        intent: {
          kind: 'interactive-shell',
          cwd: home,
          shellSetup: 'true',
          shellProfile: profile('tcsh', 'csh', TCSH, interactive),
        },
        platform: 'linux',
        env: { PATH: '/usr/bin' },
      });
      const [exec, sh, dashC, inner] = readCshWords(lineAfterSetup(spawn));
      expect([exec, sh, dashC]).toEqual(['exec', '/bin/sh', '-c']);
      expect(decoded(inner!)).toBe(
        `exec ${formatCommandLine({ command: TCSH, args: interactive }, 'posix')}`
      );
    }
  );

  it('re-enters the shell with plain csh words otherwise', () => {
    const spawn = resolveLocalPtySpawn({
      intent: {
        kind: 'interactive-shell',
        cwd: home,
        shellSetup: 'true',
        shellProfile: profile('tcsh', 'csh', TCSH, ['-i', "it's", 'two\nlines', 'bang!', '']),
      },
      platform: 'linux',
      env: { PATH: '/usr/bin' },
    });
    expect(readCshWords(lineAfterSetup(spawn))).toEqual([
      'exec',
      TCSH,
      '-i',
      "it's",
      'two\nlines',
      'bang!',
      '',
    ]);
  });
});

describe('resolveLocalPtySpawn and the size of one argument', () => {
  const big = 'x'.repeat(140_000);
  const intent = (shellSetup?: string) => ({
    kind: 'run-command' as const,
    cwd: home,
    command: { kind: 'argv' as const, command: 'printf', args: ['%s', big] },
    ...(shellSetup ? { shellSetup } : {}),
    shellProfile: profile('bash', 'posix', '/bin/bash', []),
  });

  it('refuses a line longer than one argument on Linux, naming its size', () => {
    expect(() =>
      resolveLocalPtySpawn({ intent: intent('true'), platform: 'linux', env: { PATH: '/usr/bin' } })
    ).toThrow(CommandTooLongError);
    expect(() =>
      resolveLocalPtySpawn({ intent: intent('true'), platform: 'linux', env: { PATH: '/usr/bin' } })
    ).toThrow(/The command is 140,0\d\d bytes/);
  });

  it('refuses an argument longer than one argument on Linux without a shell setup too', () => {
    expect(() =>
      resolveLocalPtySpawn({ intent: intent(), platform: 'linux', env: { PATH: '/usr/bin' } })
    ).toThrow(CommandTooLongError);
  });

  it('leaves the limit to the system elsewhere', () => {
    expect(() =>
      resolveLocalPtySpawn({
        intent: intent('true'),
        platform: 'darwin',
        env: { PATH: '/usr/bin' },
      })
    ).not.toThrow();
  });
});
