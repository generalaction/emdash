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

function resolve(shell: Shell, shellSetup: string, command?: string | string[]) {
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
      command === undefined
        ? { kind: 'interactive-shell', ...shared }
        : {
            kind: 'run-command',
            ...shared,
            command:
              typeof command === 'string'
                ? { kind: 'shell-line', commandLine: command }
                : { kind: 'argv', command: command[0]!, args: command.slice(1) },
          },
  });
}

/** The line the shell reads. */
function line(shell: Shell, setup: string, command?: string | string[]): string {
  const { invocation } = resolve(shell, setup, command);
  return invocation.kind === 'argv'
    ? invocation.argv.at(-1)!
    : invocation.rawArguments.replace(/^(?:\/\w )+/u, '');
}

const REPORT = 'node -p JSON.stringify([process.env.FOO,process.env.BAR])';

/** What the script prints after the setup, and the exit code. By default it reports FOO and BAR. */
function run(shell: Shell, setup: string, script?: string | string[]) {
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

  it('gets no space for a final caret either', () => {
    expect(line('cmd', 'cd nope^', 'pnpm install')).toMatch(/^cd nope\|\| /u);
  });

  it.runIf(runs('cmd'))('reaches the command unchanged', () => {
    expect(run('cmd', 'set FOO=a& set BAR=1')).toEqual({ status: 0, stdout: '["a","1"]' });
    expect(run('cmd', 'cd nope^')).toEqual({ status: 1, stdout: '' });
    expect(run('cmd', 'set BAR=1\nset FOO=a^')).toEqual({ status: 0, stdout: '["a","1"]' });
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

describe('a cmd shell setup of several lines', () => {
  it.each([
    ['line breaks', 'set FOO=a\r\nset BAR=b\n', 'set FOO=a& set BAR=b'],
    ['blank lines', '\n  \nset FOO=a\n\nset BAR=b', 'set FOO=a& set BAR=b'],
    ['comments', 'rem first\n@REM\n:: second\nset FOO=a\nrem last', 'set FOO=a'],
    ['a command that starts like a comment', 'remote.cmd', 'remote.cmd'],
    ['a continued line', 'call env.cmd ^\n  --flag', 'call env.cmd   --flag'],
    ['a continued line after an escaped caret', 'set FOO=a^^^\nb', 'set FOO=a^^b'],
    ['a line that ends in an escaped caret', 'set FOO=a^^\nset BAR=b', 'set FOO=a^^& set BAR=b'],
    ['indented lines', '  set FOO=a\n\tset BAR=b', 'set FOO=a& set BAR=b'],
  ])('fits the one line cmd reads: %s', (_, setup, expected) => {
    expect(line('cmd', setup, 'pnpm install')).toBe(`${expected}|| exit& pnpm install`);
    expect(line('cmd', setup)).toBe(expected);
  });

  it.each(['rem only a comment', '\r\n'])('runs just the command after %j', (setup) => {
    expect(line('cmd', setup, 'pnpm install')).toBe('pnpm install');
    expect(line('cmd', setup)).toBe('');
  });

  it('counts only the quotes that reach cmd before an agent', () => {
    expect(() => line('cmd', 'rem 5" wide\nset A="x', ['agent', 'a & b'])).toThrow('quotes');
    expect(line('cmd', 'rem 5" wide\nset A=x', ['agent', 'a & b'])).toContain('set A=x|| exit& ');
  });

  it.runIf(runs('cmd'))('runs every line, then the command if the last one succeeds', () => {
    const both = { status: 0, stdout: '["a","b"]' };
    expect(run('cmd', 'set FOO=a\r\nrem note\r\nset BAR=b\r\n')).toEqual(both);
    expect(run('cmd', 'cd nope 2>nul\nset FOO=a\nset BAR=b')).toEqual(both);
    expect(run('cmd', 'set FOO=a\ncmd /c exit 3')).toEqual({ status: 3, stdout: '' });
  });

  it.runIf(runs('cmd'))('continues a line only after an odd number of carets', () => {
    expect(run('cmd', 'set FOO=a^^^\nb\nset BAR=1')).toEqual({ status: 0, stdout: '["a^b","1"]' });
    expect(run('cmd', 'set BAR=1', 'echo a^^^\nb')).toEqual({ status: 0, stdout: 'a^b' });
  });

  it.runIf(runs('cmd'))('keeps a space out of a value that ends in an escaped caret', () => {
    expect(run('cmd', 'set FOO=a^^\nset BAR=b')).toEqual({ status: 0, stdout: '["a^","b"]' });
    expect(run('cmd', 'set BAR=b\nset FOO=a^^')).toEqual({ status: 0, stdout: '["a^","b"]' });
  });

  it.runIf(runs('cmd'))('runs an indented program in quotes first', () => {
    const program = `  "${process.execPath}" -e "console.log('first')"`;
    const both = { status: 0, stdout: 'first\nran' };
    expect(run('cmd', `rem note\n${program}`, 'echo ran')).toEqual(both);
    expect(run('cmd', '', `${program}\necho ran`)).toEqual(both);
    const agent = [process.execPath, '-p', "'ran'"];
    expect(run('cmd', `rem note\n${program}`, agent)).toEqual(both);
  });
});

describe('a script of several lines in cmd', () => {
  it('fits the one line cmd reads', () => {
    expect(line('cmd', '', 'npm install\ncopy a b\n')).toBe('npm install& copy a b');
    expect(line('cmd', 'set FOO=a', 'npm install\ncopy a b')).toBe(
      'set FOO=a|| exit& npm install& copy a b'
    );
  });

  it.runIf(runs('cmd'))('runs every line and ends like the last one', () => {
    const script = 'echo one\r\ncd nope 2>nul\r\necho two\r\ncmd /c exit 5\r\n';
    for (const setup of ['', 'set FOO=a']) {
      const { status, stdout } = run('cmd', setup, script);
      expect([status, stdout.split('\r\n')]).toEqual([5, ['one', 'two']]);
    }
    expect(run('cmd', 'cmd /c exit 3', script)).toEqual({ status: 3, stdout: '' });
  });
});

describe('a Git Bash or WSL shell setup', () => {
  const setups = [
    'export FOO=a BAR=b;',
    'export FOO=a BAR=b # note',
    'export FOO=a\nexport BAR=b\n',
  ];

  it.each(['bash', 'wsl'] as const)('ends before the command in %s', (shell) => {
    for (const setup of setups) {
      expect(line(shell, setup, 'pnpm install')).toBe(
        `${setup}\ncase $? in 0) ;; *) exit $? ;; esac\npnpm install`
      );
    }
  });

  it.runIf(runs('bash'))('runs, then the command, in Git Bash', { timeout: 30_000 }, () => {
    for (const setup of setups) {
      expect(run('bash', setup)).toEqual({ status: 0, stdout: '["a","b"]' });
    }
    expect(run('bash', '(exit 3) # note')).toEqual({ status: 3, stdout: '' });
  });
});
describe('a terminal after a shell setup', () => {
  it('enters the Linux shell of the user in WSL, not wsl.exe', () => {
    expect(line('wsl', 'export FOO=a')).toMatch(/\nexec "\$\{SHELL:-\/bin\/sh\}" -l$/u);
  });

  it('enters Git Bash again in Git Bash', () => {
    expect(line('bash', 'export FOO=a')).toContain(`\nexec '${EXECUTABLES.bash}' -il`);
  });
});
