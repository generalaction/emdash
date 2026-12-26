import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { readCshWords } from '../testing/csh-words';
import {
  assertFitsOneArgument,
  CommandTooLongError,
  formatCommandLine,
  formatPosixTrampoline,
  MAX_ARGUMENT_BYTES,
  quoteArg,
  UnquotableShellArgumentError,
  type ShellFamily,
} from './command';

// Law: arguments reach the program unchanged through every supported shell, including
// control characters, quotes, shell syntax, characters beyond the Basic Multilingual Plane
// and very long values. For every argument vector:
// - `formatCommandLine(argv, family, shell)`, run by a real shell of that family, starts exactly
//   that argv, and the shell does nothing else (its scratch directory stays empty);
// - `formatPosixTrampoline(posix line)`, read by any supported login shell, does the same; its
//   words are fixed (the reference csh reader reads them) and it holds no character beyond the
//   Basic Multilingual Plane;
// - a POSIX line for a shell the resolver does not single out is the plain POSIX form;
// - a value no command line can carry is refused with UnquotableShellArgumentError, and a line
//   longer than one argument may be is refused with CommandTooLongError naming its size.
//
// sh, bash and zsh run wherever they are installed; dash, fish, tcsh/csh, busybox sh and pwsh
// join when present. Each shell start runs a batch of up to BATCH generated vectors, so the run
// count (FC_NUM_RUNS) sets the number of vectors per shell, not the number of shell starts.

// fc.sample takes the run count and seed from the shared fast-check setup.
const { numRuns = 100, seed } = fc.readConfigureGlobal();
const TIMEOUT = Math.max(15_000, 30 * numRuns);
const BATCH = 50;

const scratch = mkdtempSync(join(tmpdir(), 'cmdline-prop-'));
const home = mkdtempSync(join(tmpdir(), 'cmdline-prop-home-'));
// PowerShell runs where file globs would match.
const globs = mkdtempSync(join(tmpdir(), 'cmdline-prop-globs-'));
for (const name of ['a', 'ab', 'b.txt']) writeFileSync(join(globs, name), '');
mkdirSync(join(globs, 'dir'));
afterAll(() => {
  for (const directory of [scratch, home, globs]) {
    rmSync(directory, { recursive: true, force: true });
  }
});

// The real shells, and the `printf` the PowerShell lines call, are POSIX programs: they run on
// POSIX hosts only.
function locate(name: string): string | undefined {
  if (process.platform === 'win32') return undefined;
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  return found.status === 0 && found.stdout.trim() ? found.stdout.trim() : undefined;
}

type Shell = { name: string; family: 'posix' | 'csh'; path: string; args: string[] };
const shells: Shell[] = (
  [
    ['sh', 'posix', ['-c']],
    ['bash', 'posix', ['-c']],
    ['zsh', 'posix', ['-f', '-c']],
    ['dash', 'posix', ['-c']],
    ['fish', 'posix', ['--no-config', '-c']],
    ['tcsh', 'csh', ['-f', '-c']],
    ['csh', 'csh', ['-f', '-c']],
  ] as const
).flatMap(([name, family, args]) => {
  const path = locate(name);
  return path ? [{ name, family, path, args: [...args] }] : [];
});
// One run per binary: csh is often tcsh under another name.
const seen = new Set<string>();
shells.splice(
  0,
  shells.length,
  ...shells.filter((sh) => !seen.has(realpathSync(sh.path)) && seen.add(realpathSync(sh.path)))
);
const busybox = locate('busybox');
if (busybox) shells.push({ name: 'busybox', family: 'posix', path: busybox, args: ['sh', '-c'] });
const PWSH = locate('pwsh');

const pieces = fc.constantFrom(
  ...[' ', '\t', '\n', '\r', '\v', '\f', '\u001b', '\u007f', "'", '"', '\\', '\\\\', '\\\n'],
  ...['!', '!!', '!$', '$', '$HOME', '${x}', '`', '~', '~root', '*', '?', '[a]', '{a,b}', '%s'],
  ...[';', '|', '&', '(', ')', '<', '>', '#', '%', '^', '=', '=sh', '-c', '--', '--%', '-v'],
  ...['é', '日', '’', '‘', '😀', '\u{10FFFF}', 'é', 'a*', 'a?', '*b'],
  // Characters PowerShell reads as quotes, dashes and spaces.
  ...['\u2018', '\u2019', '\u201a', '\u201b', '\u201c', '\u201d', '\u201e', '\u201f'],
  ...['\u2013', '\u2014', '\u2015', '\u2013-%', '\u2014\u2014%', '\u0085', '\u00a0', '\u2028'],
  ...['.', ':', '-a.b', '-a:b'],
  ...[`$(mkdir ${scratch}/a)`, `\`mkdir ${scratch}/b\``, `;mkdir ${scratch}/c;`],
  ...[`\nmkdir ${scratch}/d\n`, `'\nmkdir ${scratch}/e\n'`, `"; mkdir ${scratch}/f; "`]
);
const argArb = fc
  .array(fc.oneof(pieces, fc.stringMatching(/^[a-z0-9]{1,3}$/)), { maxLength: 6 })
  .map((parts) => parts.join(''));
const argvArb = fc.array(argArb, { minLength: 1, maxLength: 4 });

const SEPARATOR = 'end-of-line';
const printfArgv = (args: string[]) => ({ command: 'printf', args: ['%s\\0', ...args] });
const beyondBmp = (args: string[]) => args.some((arg) => /[\u{10000}-\u{10FFFF}]/u.test(arg));
// One printf prints a whole batch, each vector followed by SEPARATOR.
const batchArgv = (vectors: string[][]) =>
  printfArgv(vectors.flatMap((args) => [...args, SEPARATOR]));

/** Runs `line` with the shell and returns the arguments `printf '%s\0'` received. */
function received(sh: Shell, line: string): string[] {
  const out = spawnSync(sh.path, [...sh.args, line], {
    encoding: 'utf8',
    cwd: scratch,
    maxBuffer: 1 << 26,
    env: { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8' },
  });
  expect(out.error).toBeUndefined();
  expect(out.stderr).toBe('');
  expect(readdirSync(scratch)).toEqual([]);
  return out.stdout.split('\0').slice(0, -1);
}

/**
 * A trampoline without its leading `exec`, so the shell goes on to the next line; the shell
 * still reads every other word of it.
 */
function trampolineLine(posixLine: string): string {
  const trampoline = formatPosixTrampoline(posixLine);
  expect(trampoline.startsWith('exec ')).toBe(true);
  return trampoline.slice('exec '.length);
}

describe('command lines (property): arguments arrive unchanged', () => {
  it(
    'in the line built for the shell and through the /bin/sh trampoline, a batch per start',
    () => {
      const vectors = fc.sample(argvArb);
      for (const sh of shells) {
        for (let start = 0; start < vectors.length; start += BATCH) {
          const batch = vectors.slice(start, start + BATCH);
          // csh lines carry the BMP only; those vectors go through the trampoline instead.
          const refused = sh.family === 'csh' ? batch.filter(beyondBmp) : [];
          for (const args of refused) {
            expect(() => formatCommandLine(printfArgv(args), 'csh')).toThrow(
              UnquotableShellArgumentError
            );
          }
          const direct = batch.filter((args) => !refused.includes(args));
          // The shell's own line, then the whole batch through one trampoline.
          const lines = [
            formatCommandLine(batchArgv(direct), sh.family, sh.name),
            ...(refused.length
              ? [trampolineLine(formatCommandLine(batchArgv(refused), 'posix'))]
              : []),
            trampolineLine(formatCommandLine(batchArgv(batch), 'posix')),
          ];
          const order = [...direct, ...refused, ...batch];
          const got = received(sh, lines.join('\n'));
          const want = order.flatMap((args) => [...args, SEPARATOR]);
          if (JSON.stringify(got) === JSON.stringify(want)) continue;
          // Name the first vector whose words differ.
          let offset = 0;
          const failing = order.find((args) => {
            const expected = [...args, SEPARATOR];
            const same =
              JSON.stringify(got.slice(offset, offset + expected.length)) ===
              JSON.stringify(expected);
            offset += expected.length;
            return !same;
          });
          expect.fail(
            `${sh.name}: ${JSON.stringify(failing)} did not arrive unchanged` +
              (seed === undefined ? '' : ` (FC_SEED=${seed}, FC_NUM_RUNS=${numRuns})`)
          );
        }
      }
    },
    TIMEOUT
  );

  it('from a POSIX line that starts with a dash, under every /bin/sh variant', () => {
    const payloads = ['-', '--', '--help', '-v x', '-n', '-e x', '--version', '-%d', '-\\'];
    // What `eval` would run, printed instead of run; one start per variant.
    const script = payloads
      .map((payload) => readCshWords(formatPosixTrampoline(payload))[3]!)
      .map((inner) => inner.replace('eval "', `printf '%s\\0' "`))
      .join('\n');
    for (const sh of shells.filter((shell) => shell.family === 'posix' && shell.name !== 'fish')) {
      const out = spawnSync(sh.path, [...sh.args, script], { encoding: 'utf8', cwd: scratch });
      expect({ shell: sh.name, out: out.stdout.split('\0').slice(0, -1), err: out.stderr }).toEqual(
        { shell: sh.name, out: payloads, err: '' }
      );
    }
  });

  it('delivers a script unchanged through the complete trampoline, trailing newlines included', () => {
    const scripts = [
      '',
      'printf a',
      'printf a\n',
      'printf a\n\n\n',
      "printf '%s|' foo \\\n",
      "cat <<'E'\nline\nE\n",
      '\n\n\n',
    ];
    for (const sh of shells.filter((shell) => shell.family === 'posix' && shell.name !== 'fish')) {
      // One start of the shell under test, which also runs as the inner /bin/sh: for each
      // script, what eval receives (the inner part, printing instead of running), the script
      // run directly as `sh -c script`, and the script run through the whole wrapper, each
      // run with its exit status.
      const own = `${sh.path} ${sh.args.join(' ')}`;
      const wrapped = (script: string) =>
        formatPosixTrampoline(script).replace('exec /bin/sh -c ', `${own} `);
      const report = scripts
        .map((script) =>
          [
            readCshWords(formatPosixTrampoline(script))[3]!.replace('eval "', 'printf "%s" "'),
            `printf '\\001'`,
            `${own} ${quoteArg(script, 'posix')}; printf '[%s]\\001' $?`,
            `${wrapped(script)}; printf '[%s]\\001' $?`,
          ].join('\n')
        )
        .join('\n');
      const out = spawnSync(sh.path, [...sh.args, report], { encoding: 'utf8', cwd: scratch });
      const parts = out.stdout.split('\u0001');
      for (const [index, script] of scripts.entries()) {
        const [seen, direct, throughWrapper] = parts.slice(3 * index, 3 * index + 3);
        expect({ shell: sh.name, script, seen, out: throughWrapper }).toEqual({
          shell: sh.name,
          script,
          seen: script,
          out: direct,
        });
      }
    }
  });

  it(
    'delivers generated scripts to eval unchanged, whatever they end with, a batch per start',
    () => {
      const scriptArb = fc
        .tuple(argArb, fc.constantFrom('', '\n', '\n\n\n', '\\\n', ' \\\n\n', '\n.', '.\n'))
        .map(([body, ending]) => body + ending);
      const scripts = fc.sample(scriptArb);
      for (const sh of shells.filter(
        (shell) => shell.family === 'posix' && shell.name !== 'fish'
      )) {
        for (let start = 0; start < scripts.length; start += BATCH) {
          const batch = scripts.slice(start, start + BATCH);
          // The part each trampoline hands to /bin/sh, run by this shell, printing what eval
          // would receive.
          const lines = batch.map((script) =>
            readCshWords(formatPosixTrampoline(script))[3]!.replace('eval "', 'printf "%s\\0" "')
          );
          const out = spawnSync(sh.path, [...sh.args, lines.join('\n')], {
            encoding: 'utf8',
            cwd: scratch,
          });
          expect(out.stderr).toBe('');
          const seen = out.stdout.split('\0').slice(0, -1);
          const failing = batch.find((script, index) => seen[index] !== script);
          if (failing !== undefined) {
            expect.fail(`${sh.name}: ${JSON.stringify(failing)} did not reach eval unchanged`);
          }
          expect(seen).toHaveLength(batch.length);
        }
      }
    },
    TIMEOUT
  );

  it('as fixed words in the trampoline, and as csh words, read by the reference csh reader', () => {
    fc.assert(
      fc.property(argvArb, (args) => {
        const trampoline = formatPosixTrampoline(formatCommandLine(printfArgv(args), 'posix'));
        expect(trampoline).not.toMatch(/[\u{10000}-\u{10FFFF}]/u);
        expect(readCshWords(trampoline).slice(0, 3)).toEqual(['exec', '/bin/sh', '-c']);
        if (beyondBmp(args)) {
          expect(() => formatCommandLine(printfArgv(args), 'csh')).toThrow(
            UnquotableShellArgumentError
          );
          return;
        }
        expect(readCshWords(formatCommandLine(printfArgv(args), 'csh'))).toEqual([
          'printf',
          '%s\\0',
          ...args,
        ]);
      })
    );
  });

  it('in the plain POSIX form for every shell the resolver does not single out', () => {
    // Bare when only safe characters, otherwise single quotes with `'` written `'\''`.
    const plainPosix = (value: string) =>
      value === ''
        ? "''"
        : /^[a-zA-Z0-9.,_:/@=+-]+$/u.test(value)
          ? value
          : `'${value.replaceAll("'", "'\\''")}'`;
    const shellIds = fc.oneof(
      fc.constantFrom(undefined, 'sh', 'bash', 'dash', 'ksh', 'nu', 'xonsh', 'elvish'),
      fc.string().filter((id) => id !== 'fish' && id !== 'zsh')
    );
    fc.assert(
      fc.property(argvArb, shellIds, (args, shell) => {
        expect(formatCommandLine(printfArgv(args), 'posix', shell)).toBe(
          ['printf', '%s\\0', ...args].map(plainPosix).join(' ')
        );
      })
    );
  });

  it(
    'up to the size of one argument, and refused with the size just beyond it',
    () => {
      const unit = 'a line with \'quotes\', "double", $HOME, `ticks` and an emoji 😀!\n';
      // Each shell start reads a value of up to 128 KiB, so each shell gets one size.
      const lengths = fc.sample(
        fc.integer({ min: 1, max: MAX_ARGUMENT_BYTES - 64 }),
        shells.length
      );
      for (const [index, sh] of shells.entries()) {
        // Cut by code points, so no surrogate pair is split.
        const value = Array.from(unit.repeat(Math.ceil(lengths[index]! / unit.length)))
          .slice(0, lengths[index])
          .join('');
        const posix = formatCommandLine(printfArgv([value]), 'posix', sh.name);
        const line = sh.family === 'csh' ? formatPosixTrampoline(posix) : posix;
        if (Buffer.byteLength(line) > MAX_ARGUMENT_BYTES) {
          expect(() => assertFitsOneArgument(line)).toThrow(CommandTooLongError);
          continue;
        }
        assertFitsOneArgument(line);
        expect(received(sh, line)).toEqual([value]);
      }
      const over = 'x'.repeat(MAX_ARGUMENT_BYTES + 1);
      expect(() => assertFitsOneArgument(over)).toThrow(
        `The command is ${(MAX_ARGUMENT_BYTES + 1).toLocaleString('en-US')} bytes`
      );
    },
    TIMEOUT
  );

  it.skipIf(!PWSH)(
    'in PowerShell lines, under pwsh, in a directory where globs match',
    () => {
      // One pwsh start costs about 350 ms, so the vectors share one process and one native
      // call, with the globs always among them.
      const samples = [
        ['*', '?', 'a*', 'a?', '*b', '[a]', 'b.*', '~'],
        ...fc.sample(
          argvArb.filter((args) => !args.includes('--%')),
          numRuns
        ),
      ];
      // One native call prints every vector, each followed by SEPARATOR.
      const out = spawnSync(
        PWSH!,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          formatCommandLine(batchArgv(samples), 'powershell'),
        ],
        { encoding: 'utf8', cwd: globs, env: { PATH: process.env.PATH, HOME: home } }
      );
      expect(out.stdout.split('\0').slice(0, -1)).toEqual(
        samples.flatMap((args) => [...args, SEPARATOR])
      );
      expect(readdirSync(scratch)).toEqual([]);
    },
    TIMEOUT
  );

  it('refuses what no command line can carry', () => {
    for (const family of ['posix', 'csh', 'powershell', 'windows-cmd'] as ShellFamily[]) {
      expect(() => quoteArg('a\0b', family)).toThrow(UnquotableShellArgumentError);
      expect(() => quoteArg('a\ud800b', family)).toThrow(UnquotableShellArgumentError);
    }
    expect(() => quoteArg('😀', 'csh')).toThrow(UnquotableShellArgumentError);
    expect(() => quoteArg('--%', 'powershell')).toThrow(UnquotableShellArgumentError);
  });
});
