import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  terminalCommandArgs,
  terminalInteractiveShellArgs,
  terminalShellFamily,
} from '#primitives/terminal-shell/api';
import { resolveLocalPtySpawn, type ResolvedPtyShellProfile } from './local-spawn';

// Shell setups of every shape in the shells of Windows. The lines are checked on every system,
// and run through the real shells on Windows.

const EXECUTABLES = {
  cmd: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
  bash: join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
  wsl: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe'),
};
type Shell = keyof typeof EXECUTABLES;

function shellProfile(shell: Shell): ResolvedPtyShellProfile {
  return {
    id: shell,
    resolvedShellId: shell,
    resolvedFromSystem: false,
    executable: EXECUTABLES[shell],
    family: terminalShellFamily(shell),
    interactiveArgs: terminalInteractiveShellArgs(shell),
    commandArgs: terminalCommandArgs(shell),
  };
}

function resolve(shell: Shell, shellSetup: string, commandLine?: string) {
  const shared = {
    cwd: tmpdir(),
    shellSetup,
    shellProfile: shellProfile(shell),
  };
  return resolveLocalPtySpawn({
    platform: 'win32',
    env: Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => !!entry[1])
    ),
    intent:
      commandLine === undefined
        ? { kind: 'interactive-shell', ...shared }
        : { kind: 'run-command', ...shared, command: { kind: 'shell-line', commandLine } },
  });
}

/** The line the shell reads. */
function line(shell: Shell, setup: string, commandLine?: string): string {
  const { invocation } = resolve(shell, setup, commandLine);
  return invocation.kind === 'argv'
    ? invocation.argv.at(-1)!
    : invocation.rawArguments.replace(/^(?:\/\w )+/u, '');
}

const REPORT = 'node -p JSON.stringify([process.env.FOO,process.env.BAR])';

/** What the script prints after the setup, and the exit code. By default it reports FOO and BAR. */
function run(shell: Shell, setup: string, script?: string) {
  const report = shell === 'cmd' ? REPORT : REPORT.replace(/JSON.*/u, "'$&'");
  const { invocation, cwd, env } = resolve(shell, setup, script ?? report);
  const verbatim = invocation.kind === 'windows-command-line';
  const result = spawnSync(
    invocation.executable,
    invocation.kind === 'argv' ? [...invocation.argv] : [invocation.rawArguments],
    { cwd, env, encoding: 'utf8', windowsVerbatimArguments: verbatim }
  );
  return { status: result.status, stdout: result.stdout.trim() };
}

const runs = (shell: Shell) => process.platform === 'win32' && existsSync(EXECUTABLES[shell]);

describe('a value set by a cmd shell setup', () => {
  it('gets no space before the command', () => {
    expect(line('cmd', 'set FOO=a', 'pnpm install')).toMatch(/^set FOO=a\S/u);
  });

  it('keeps a final caret from escaping the operator', () => {
    expect(line('cmd', 'cd nope^', 'pnpm install')).toMatch(/^cd nope\^ /u);
  });

  it.runIf(runs('cmd'))('reaches the command unchanged', () => {
    expect(run('cmd', 'set FOO=a& set BAR=1')).toEqual({ status: 0, stdout: '["a","1"]' });
    expect(run('cmd', 'cd nope^')).toEqual({ status: 1, stdout: '' });
  });
});

describe('a cmd shell setup with alternatives', () => {
  it('ends before the command', () => {
    expect(line('cmd', 'a || b', 'pnpm install')).toBe('a || b|| exit& pnpm install');
  });

  it.runIf(runs('cmd'))('runs the command unless all of them fail', () => {
    const succeeds = { status: 0, stdout: 'ran' };
    expect(run('cmd', 'ver>nul || cd nope', 'echo ran')).toEqual(succeeds);
    expect(run('cmd', 'cd nope 2>nul || ver>nul', 'echo ran')).toEqual(succeeds);
    expect(run('cmd', 'cd nope 2>nul || cmd /c exit 4', 'echo ran')).toEqual({
      status: 4,
      stdout: '',
    });
  });
});
