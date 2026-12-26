import { describe, expect, it } from 'vitest';
import {
  planExecutableLaunch,
  resolveCmdExecutable,
  withWindowsSafeExeSearchEnv,
} from './executable-launch';
import { planShellLaunch } from './shell-launch';

describe('planExecutableLaunch', () => {
  it('rejects a POSIX ComSpec path on a Windows host', () => {
    expect(
      resolveCmdExecutable({ ComSpec: '/evil/cmd.exe', SystemRoot: 'C:\\Windows' }, 'win32')
    ).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it('falls back from a relative ComSpec to the absolute System32 command shell', () => {
    expect(
      planShellLaunch({
        platform: 'win32',
        commandLine: 'echo safe',
        env: { ComSpec: '.\\evil.cmd', SystemRoot: 'C:\\Windows' },
      })
    ).toMatchObject({
      kind: 'windows-command-line',
      executable: 'C:\\Windows\\System32\\cmd.exe',
    });
  });

  it('keeps POSIX argv as a direct launch', () => {
    expect(
      planExecutableLaunch({
        platform: 'linux',
        command: 'provider',
        args: ['', 'hello world'],
        cwd: '/workspace',
      })
    ).toEqual({
      invocation: { kind: 'argv', executable: 'provider', argv: ['', 'hello world'] },
      cwd: '/workspace',
      diagnostics: [],
    });
  });

  it('preserves an already quoted command for POSIX and Windows shell paths', () => {
    const commandLine = '"echo hello"';

    expect(
      planShellLaunch({
        platform: 'linux',
        commandLine,
        env: {},
      })
    ).toEqual({ kind: 'argv', executable: '/bin/sh', argv: ['-c', commandLine] });

    expect(
      planShellLaunch({
        platform: 'win32',
        commandLine,
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      })
    ).toEqual({
      kind: 'windows-command-line',
      executable: 'C:\\Windows\\System32\\cmd.exe',
      rawArguments: '/d /s /c ""echo hello""',
    });

    expect(
      planShellLaunch({
        platform: 'win32',
        commandLine,
        env: {},
        shellProfile: {
          executable: 'C:\\Program Files\\PowerShell\\pwsh.exe',
          family: 'powershell',
          commandArgs: ['-Command'],
        },
      })
    ).toEqual({
      kind: 'argv',
      executable: 'C:\\Program Files\\PowerShell\\pwsh.exe',
      argv: ['-Command', commandLine],
    });
  });

  it('resolves an npm-style cmd shim from a quoted mixed-case Path', () => {
    const provider = 'C:\\Program Files\\npm shims\\provider.CMD';
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'provider',
      args: [
        '',
        'hello world',
        'embedded"quote',
        '%TOKEN%',
        'bang!',
        'caret^',
        'ampersand&',
        'pipe|',
        'less<',
        'greater>',
        '(parentheses)',
        'space trailing\\',
        'ユニコード',
        '/c',
        'x & echo injected',
      ],
      cwd: 'C:\\Work Space',
      env: {
        Path: '"C:\\Program Files\\npm shims";C:\\Windows\\System32',
        pathext: '.EXE;.CMD',
        cOmSpEc: '"C:\\Windows\\System32\\cmd.exe"',
      },
      fileExists: (candidate) => candidate === provider,
    });

    expect(plan).toEqual({
      invocation: {
        kind: 'windows-command-line',
        executable: 'C:\\Windows\\System32\\cmd.exe',
        rawArguments:
          '/e:ON /v:OFF /d /c ""C:\\Program Files\\npm shims\\provider.CMD" "" "hello world" "embedded""quote" "%%cd:~,%TOKEN%%cd:~,%" "bang!" "caret^" "ampersand&" "pipe|" "less<" "greater>" "(parentheses)" "space trailing\\\\" ユニコード /c "x & echo injected""',
      },
      cwd: 'C:\\Work Space',
      diagnostics: [],
      resolvedExecutable: provider,
    });
  });

  it('prefers the cmd shim over an extensionless sibling for a resolved npm bin path', () => {
    const bare = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\pi';
    const shim = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\pi.CMD';
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: bare,
      args: ['--session', 'abc'],
      cwd: 'C:\\work',
      env: { PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      fileExists: (candidate) => candidate === bare || candidate === shim,
    });

    expect(plan).toMatchObject({
      invocation: {
        kind: 'windows-command-line',
        executable: 'C:\\Windows\\System32\\cmd.exe',
        rawArguments: expect.stringContaining(shim),
      },
      diagnostics: [],
    });
  });

  it('falls back to a bare extensionless file when no PATHEXT sibling exists', () => {
    const bare = 'C:\\Tools\\provider';
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: bare,
      args: ['run'],
      cwd: 'C:\\work',
      env: { PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      fileExists: (candidate) => candidate === bare,
    });

    expect(plan).toMatchObject({
      invocation: { kind: 'argv', executable: bare, argv: ['run'] },
      diagnostics: [],
    });
  });

  it('preserves an unresolved command as a direct spawn failure', () => {
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'missing-provider',
      args: ['a&b', '%PATH%', 'a\\"b', 'trailing\\'],
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      fileExists: () => false,
    });

    expect(plan.invocation).toEqual({
      kind: 'argv',
      executable: 'missing-provider',
      argv: ['a&b', '%PATH%', 'a\\"b', 'trailing\\'],
    });
  });

  it('searches PATH for commands that already have an extension', () => {
    const provider = 'C:\\Tools With Spaces\\provider.cmd';
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'provider.cmd',
      args: ['run'],
      cwd: 'C:\\work',
      env: { PATH: 'C:\\Tools With Spaces', ComSpec: 'C:\\Windows\\cmd.exe' },
      fileExists: (candidate) => candidate === provider,
    });

    expect(plan.invocation).toMatchObject({
      kind: 'windows-command-line',
      executable: 'C:\\Windows\\cmd.exe',
      rawArguments: expect.stringContaining(provider),
    });
    expect(plan.diagnostics).toEqual([]);
  });

  it('resolves relative paths against the Windows cwd', () => {
    const provider = 'C:\\work\\tools\\provider.exe';
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: '.\\tools\\provider.exe',
      args: ['run'],
      cwd: 'C:\\work',
      env: {},
      fileExists: (candidate) => candidate === provider,
    });

    expect(plan).toMatchObject({
      invocation: { kind: 'argv', executable: provider },
      diagnostics: [],
    });
  });

  it('runs native executables directly with exact argv', () => {
    const args = [
      '',
      '"quoted"',
      '%TOKEN%',
      'bang!',
      'caret^',
      'ampersand&',
      'pipe|',
      'less<',
      'greater>',
      '(parentheses)',
      'trailing\\',
      'ユニコード',
      '/c',
      '--flag=value',
    ];
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'C:\\Program Files\\Provider\\provider.exe',
      args,
      cwd: 'C:\\Work Space',
      env: {},
      fileExists: () => true,
    });

    expect(plan).toMatchObject({
      invocation: {
        kind: 'argv',
        executable: 'C:\\Program Files\\Provider\\provider.exe',
        argv: args,
      },
    });
  });

  it.each(['.exe', '.com'])('runs native %s files directly', (extension) => {
    const executable = `C:\\Tools\\provider${extension}`;
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: executable,
      args: ['run'],
      cwd: 'C:\\work',
      env: {},
      fileExists: (candidate) => candidate === executable,
    });

    expect(plan).toMatchObject({
      invocation: { kind: 'argv', executable, argv: ['run'] },
      diagnostics: [],
    });
  });

  it('uses the selected PowerShell profile for ps1 files', () => {
    const args = [
      '',
      '-NoProfile',
      'embedded"quote',
      '%TOKEN%',
      'bang!',
      'caret^',
      'ampersand&',
      'pipe|',
      'less<',
      'greater>',
      '(parentheses)',
      'trailing\\',
      'ユニコード',
      'x | injected',
    ];
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'C:\\Scripts\\provider.ps1',
      args,
      cwd: 'C:\\work',
      env: {},
      shellProfile: { family: 'powershell', executable: 'C:\\Program Files\\PowerShell\\pwsh.exe' },
      fileExists: () => true,
    });

    expect(plan).toMatchObject({
      invocation: {
        kind: 'argv',
        executable: 'C:\\Program Files\\PowerShell\\pwsh.exe',
        argv: [
          '-NoLogo',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          'C:\\Scripts\\provider.ps1',
          ...args,
        ],
      },
    });
  });

  it('uses Windows PowerShell from SystemRoot for a ps1 file without a selected profile', () => {
    const script = 'C:\\Scripts\\provider.ps1';
    const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: script,
      args: ['run'],
      cwd: 'C:\\work',
      env: { SystemRoot: 'C:\\Windows' },
      fileExists: (candidate) => candidate === script || candidate === powershell,
    });

    expect(plan).toMatchObject({
      invocation: {
        kind: 'argv',
        executable: powershell,
        argv: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'run'],
      },
      diagnostics: [],
    });
  });

  it('preserves an unresolved command as a direct spawn failure', () => {
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'missing-provider',
      args: ['run'],
      cwd: 'C:\\work',
      env: { PATH: 'C:\\tools', PATHEXT: '.EXE;.CMD' },
      fileExists: () => false,
    });

    expect(plan).toMatchObject({
      invocation: { kind: 'argv', executable: 'missing-provider', argv: ['run'] },
      diagnostics: [{ type: 'command-not-found', command: 'missing-provider' }],
    });
  });

  it('uses SystemRoot for cmd when ComSpec is absent', () => {
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'C:\\tools\\provider.bat',
      args: [],
      cwd: 'C:\\work',
      env: { SYSTEMROOT: 'C:\\Windows' },
      fileExists: () => true,
    });

    expect(plan.invocation.executable).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it('does not search the working directory or relative PATH entries for bare commands', () => {
    const candidates: string[] = [];
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'git',
      args: [],
      cwd: 'C:\\evil-repo',
      env: { PATH: '.;C:\\Tools' },
      fileExists: (candidate) => {
        candidates.push(candidate);
        return candidate === 'C:\\evil-repo\\git.exe';
      },
    });

    expect(plan.invocation).toMatchObject({ executable: 'git', kind: 'argv' });
    expect(plan.diagnostics).toEqual([{ type: 'command-not-found', command: 'git' }]);
    expect(candidates).toEqual([
      'C:\\Tools\\git.COM',
      'C:\\Tools\\git.EXE',
      'C:\\Tools\\git.BAT',
      'C:\\Tools\\git.CMD',
      'C:\\Tools\\git',
    ]);
  });

  it('continues PATH lookup when an earlier executable check is denied', () => {
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'git',
      args: [],
      env: { PATH: 'C:\\blocked;C:\\safe' },
      fileExists: (candidate) => {
        if (candidate.startsWith('C:\\blocked\\')) {
          throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        }
        return candidate === 'C:\\safe\\git.EXE';
      },
    });

    expect(plan.invocation).toMatchObject({ executable: 'C:\\safe\\git.EXE' });
    expect(plan.diagnostics).toEqual([]);
  });

  it('treats drive-relative commands as explicit paths', () => {
    const plan = planExecutableLaunch({
      platform: 'win32',
      command: 'C:tools\\git.exe',
      args: [],
      cwd: 'C:\\work',
      env: { PATH: 'C:\\safe' },
      fileExists: (candidate) => candidate === 'C:\\work\\tools\\git.exe',
    });

    expect(plan.invocation).toMatchObject({ executable: 'C:\\work\\tools\\git.exe' });
  });

  it('removes case variants of the libuv cwd-search opt-out before setting the safe value', () => {
    expect(
      withWindowsSafeExeSearchEnv(
        { Path: 'C:\\safe', noDefaultCurrentDirectoryInExePath: '0', Other: 'x' },
        'win32'
      )
    ).toEqual({ Path: 'C:\\safe', Other: 'x', NoDefaultCurrentDirectoryInExePath: '1' });
  });

  it('strips relative and drive-relative Windows PATH entries', () => {
    expect(
      withWindowsSafeExeSearchEnv(
        { PATH: '.;\\tmp\\bin;"C:\\Tools"', Path: 'C:\\Duplicate' },
        'win32'
      )
    ).toEqual({ PATH: '"C:\\Tools"', NoDefaultCurrentDirectoryInExePath: '1' });
  });
});
