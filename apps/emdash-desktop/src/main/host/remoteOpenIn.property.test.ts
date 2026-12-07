import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildRemoteSshAuthority,
  buildRemoteSshCommand,
  buildRemoteTerminalExecArgs,
} from './remoteOpenIn';

// Law: for every SSH host, user, port and remote path, the command line handed to a POSIX shell
// for "Open in Terminal/iTerm2/Warp" makes the shell run `ssh` with exactly the argv the
// shell-free launchers (Ghostty, Kitty, Alacritty, Kaku) pass, the SSH authority is the host as
// given when it already names a user and `user@host` otherwise, the port is passed with `-p` and
// a terminal is requested with `-t`, and the remote command, run by
// the remote shell, changes into exactly the requested path. Nothing in host, user or path is
// ever interpreted by either shell. Checked by running the strings through a real `sh -c`.
//
// Guards:
// - 2858f94533 (#1028), Terminal/iTerm2/Warp half: username, host, port and path were
//   placed in the ssh command line without quoting; its VS Code/Cursor remote URL half is not
//   tested here.
// - d22d1cab79 (#1217), remoteOpenIn.ts half: a host that already carried `user@` got the
//   username prepended again, and the remote command was wrapped in double quotes, so the local
//   shell still expanded the `cd` path; its VS Code/Cursor URL authority and osascript halves are
//   not tested here.
//
// Run count and seed come from tooling/vitest/setup-fast-check.mjs.

const shellChar = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...'abcxyz019.-_'.split('')) },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      ' ',
      '\t',
      "'",
      '"',
      '\\',
      '$',
      '`',
      ';',
      '&',
      '|',
      '(',
      ')',
      '<',
      '>',
      '*',
      '?',
      '[',
      '~',
      '#',
      '!',
      '{',
      '}',
      '\n',
      '%',
      '$(',
      "'\\''"
    ),
  },
  { weight: 1, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) }
);
const text = (minLength: number) =>
  fc.string({ unit: shellChar, minLength, maxLength: 10 }).filter((s) => !s.includes('\0'));

const host = fc.oneof(
  fc.constantFrom('example.internal', '10.0.0.1', 'ops@example.internal', 'my host'),
  text(1).filter((s) => s.trim().length > 0),
  fc.tuple(text(1), text(1)).map(([user, name]) => `${user}@${name}`)
);
const username = fc.oneof(fc.constantFrom('', 'azureuser', ' ops '), text(0));
const port = fc.oneof(fc.constantFrom(22, '22', 2222), fc.integer({ min: 1, max: 65535 }));
const targetPath = fc.oneof(
  fc.constantFrom('/home/me/project', '~/repo', '/tmp/a b', "/it's"),
  text(1).map((s) => `/${s}`),
  text(1)
);

const scratch = mkdtempSync(path.join(os.tmpdir(), 'remote-open-in-property-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// The remote command hands its script to `/bin/sh -c`. That shell is modelled by `remote-sh` in
// the scratch folder: it defines `cd` as a function that prints its operand and stops, then runs
// the script it was given.
const REMOTE_SH = path.join(scratch, 'remote-sh');
writeFileSync(REMOTE_SH, `#!/bin/sh\ncd() { printf 'CD:%s' "$1"; exit 0; }\nshift\neval "$1"\n`);
chmodSync(REMOTE_SH, 0o755);

// `ssh` is replaced by a function printing each argument NUL-terminated, then running the remote
// command (the last argument) as the remote shell would, with its `/bin/sh` replaced by the model
// above. PATH points at a folder holding only that model, so nothing real can run.
const SSH_STUB = [
  `ssh() { for a in "$@"; do printf '%s\\000' "$a"; last=$a; done;`,
  `case $last in "exec /bin/sh -c "*) last="exec '${REMOTE_SH}' -c \${last#"exec /bin/sh -c "}";; esac;`,
  `eval "$last"; exit 0; };`,
].join(' ');

function runInShell(commandLine: string): { argv: string[]; cdTarget: string | undefined } {
  const result = spawnSync('/bin/sh', ['-c', `${SSH_STUB}\n${commandLine}`], {
    cwd: scratch,
    env: { PATH: scratch, HOME: scratch },
    encoding: 'utf8',
    timeout: 5_000,
  });
  const stdout = result.stdout ?? '';
  const cdIndex = stdout.lastIndexOf('CD:');
  const argvText = cdIndex === -1 ? stdout : stdout.slice(0, cdIndex);
  return {
    argv: argvText.split('\0').slice(0, -1),
    cdTarget: cdIndex === -1 ? undefined : stdout.slice(cdIndex + 3),
  };
}

function expectedAuthority(hostValue: string, user: string): string {
  const trimmedHost = hostValue.trim();
  if (!trimmedHost || trimmedHost.includes('@')) return trimmedHost;
  return user.trim() ? `${user.trim()}@${trimmedHost}` : trimmedHost;
}

// Each run spawns one real shell; FC_NUM_RUNS=2000 needs more than the default 5 s.
const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('remote open-in command properties', () => {
  // POSIX only: the command lines are run through /bin/sh.
  it.skipIf(process.platform === 'win32')(
    'hands ssh exactly the intended argv and cds into exactly the requested path',
    () => {
      fc.assert(
        fc.property(host, username, port, targetPath, (hostValue, user, portValue, target) => {
          const input = { host: hostValue, username: user, port: portValue, targetPath: target };
          const execArgs = buildRemoteTerminalExecArgs(input);

          expect(execArgs[0]).toBe('ssh');
          expect(execArgs[1]).toBe(expectedAuthority(hostValue, user));
          expect(buildRemoteSshAuthority(hostValue, user)).toBe(execArgs[1]);

          const shell = runInShell(buildRemoteSshCommand(input));
          expect(shell.argv).toEqual(execArgs.slice(1));
          // ssh connects to the requested port and allocates a terminal for the remote command.
          const portFlag = shell.argv.indexOf('-p', 1);
          expect(portFlag > 0 ? shell.argv[portFlag + 1] : 'no -p').toBe(String(portValue));
          expect(shell.argv.slice(1, -1)).toContain('-t');
          // The argv form carries the same remote command, so both forms cd into `target`.
          expect(shell.cdTarget).toBe(target);
        }),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});
