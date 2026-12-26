import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveLocalPtySpawn } from './local-spawn';

// Runs a native executable through the installed Windows PowerShell and PowerShell 7.

const windows = process.platform === 'win32';
const shells = [
  join(process.env.SystemRoot ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  join(process.env.ProgramFiles ?? '', 'PowerShell', '7', 'pwsh.exe'),
].filter((shell) => windows && existsSync(shell));

const REPORT =
  'process.stdout.write(JSON.stringify([process.env.READY, process.argv.slice(2)]));' +
  'process.exitCode = Number(process.argv[1]);';

function run(shell: string, setup: string, exitCode: number, args: string[]) {
  const { invocation, cwd, env } = resolveLocalPtySpawn({
    platform: 'win32',
    env: Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => !!entry[1])
    ),
    intent: {
      kind: 'run-command',
      cwd: tmpdir(),
      command: {
        kind: 'argv',
        command: process.execPath,
        args: ['-e', REPORT, '--', String(exitCode), ...args],
      },
      shellSetup: setup,
      shellProfile: {
        id: 'powershell',
        resolvedShellId: 'powershell',
        resolvedFromSystem: false,
        executable: shell,
        family: 'powershell',
        interactiveArgs: [],
        commandArgs: ['-NoProfile', '-Command'],
      },
    },
  });
  if (invocation.kind !== 'argv') throw new Error('expected a PowerShell argv');
  const result = spawnSync(invocation.executable, [...invocation.argv], {
    cwd,
    env,
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout };
}

describe.runIf(windows)('native executables after a PowerShell setup', () => {
  it.each(shells)(
    'get their arguments and return their exit code in %s',
    (shell) => {
      const args = [
        ...['', '"', '""', 'a"b c', 'say "hi there"', 'a b\\', '\\"', '"\\', 'a\\\\"b'],
        ...['--%', '%PATH%', '%%', '100% %PATH', "it's", '\u2018\u2019\u201c\u201d', '$x `n;|&'],
        ...['one\ntwo "three"\r\n', '-a.b', '-a:b', '\t', 'é 🎉', ''],
      ];
      for (const exitCode of [0, 7]) {
        expect(run(shell, "$env:READY = 'yes'", exitCode, args)).toEqual({
          status: exitCode,
          stdout: JSON.stringify(['yes', args]),
        });
      }
    },
    60_000
  );

  it.each(shells)(
    'do not start after a setup that fails in %s',
    (shell) => {
      expect(run(shell, 'cmd /c exit 9', 0, [])).toEqual({ status: 1, stdout: '' });
    },
    60_000
  );
});
