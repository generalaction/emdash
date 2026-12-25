import { describe, expect, it } from 'vitest';
import type { ResolvedPtyShellProfile } from './local-spawn';
import { resolveLocalPtySpawn } from './local-spawn';

const powershellProfile: ResolvedPtyShellProfile = {
  id: 'pwsh',
  resolvedShellId: 'pwsh',
  resolvedFromSystem: false,
  executable: 'C:\\Program Files\\PowerShell\\pwsh.exe',
  family: 'powershell',
  interactiveArgs: ['-NoLogo'],
  commandArgs: ['-NoLogo', '-Command'],
};

describe('resolveLocalPtySpawn', () => {
  it('falls back from a relative ComSpec for Windows shell-line commands', () => {
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'cmd.exe', SystemRoot: 'C:\\Windows' },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'shell-line', commandLine: 'echo safe' },
      },
    });

    expect(resolved.invocation).toMatchObject({
      kind: 'windows-command-line',
      executable: 'C:\\Windows\\System32\\cmd.exe',
    });
  });

  it('keeps plain POSIX argv launches direct', () => {
    expect(
      resolveLocalPtySpawn({
        platform: 'linux',
        env: { SHELL: '/bin/zsh' },
        intent: {
          kind: 'run-command',
          cwd: '/workspace',
          command: { kind: 'argv', command: '/opt/provider', args: ['run', 'hello world'] },
        },
      })
    ).toEqual({
      invocation: {
        kind: 'argv',
        executable: '/opt/provider',
        argv: ['run', 'hello world'],
      },
      cwd: '/workspace',
      env: { SHELL: '/bin/zsh' },
      warnings: [],
    });
  });

  it('runs cmd shims through cmd even when PowerShell is the selected profile', () => {
    const shim = 'C:\\Program Files\\npm\\provider.cmd';
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: {
        Path: 'C:\\Program Files\\npm',
        PATHEXT: '.EXE;.CMD',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: 'provider', args: ['run', 'hello world'] },
        shellProfile: powershellProfile,
      },
      fileExists: (candidate) => candidate.toLowerCase() === shim.toLowerCase(),
    });

    expect(resolved).toMatchObject({
      invocation: {
        kind: 'windows-command-line',
        executable: 'C:\\Windows\\System32\\cmd.exe',
        rawArguments: expect.stringMatching(/^\/d \/s \/c .*provider\.cmd/i),
      },
      warnings: [],
    });
  });

  it('uses the selected PowerShell profile for ps1 files', () => {
    const script = 'C:\\Program Files\\Provider\\provider.ps1';
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: {},
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: script, args: ['run'] },
        shellProfile: powershellProfile,
      },
      fileExists: (candidate) => candidate === script,
    });

    expect(resolved).toMatchObject({
      invocation: {
        kind: 'argv',
        executable: powershellProfile.executable,
        argv: ['-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', script, 'run'],
      },
    });
  });

  it('preserves the planned PowerShell argv when shell setup wraps a ps1 file', () => {
    const script = 'C:\\Program Files\\Provider\\provider.ps1';
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: {},
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: script, args: ['run', 'hello world'] },
        shellSetup: '$env:COREPACK_HOME = "C:\\Corepack"',
        shellProfile: powershellProfile,
      },
      fileExists: (candidate) => candidate === script,
    });

    expect(resolved.invocation).toMatchObject({
      kind: 'argv',
      executable: powershellProfile.executable,
    });
    if (resolved.invocation.kind !== 'argv') throw new Error('expected argv invocation');
    expect(resolved.invocation.argv[2]).toContain('-File');
    expect(resolved.invocation.argv[2]).toContain(script);
    expect(resolved.invocation.argv[2]).toContain('hello world');
  });

  it('preserves executable argv when shell setup wraps a native Windows command', () => {
    const executable = 'C:\\Program Files\\Provider\\provider.exe';
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: {},
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: executable, args: ['run'] },
        shellSetup: '$env:COREPACK_HOME = "C:\\Corepack"',
        shellProfile: powershellProfile,
      },
      fileExists: (candidate) => candidate === executable,
    });

    expect(resolved.invocation).toMatchObject({
      kind: 'argv',
      executable: powershellProfile.executable,
    });
    if (resolved.invocation.kind !== 'argv') throw new Error('expected argv invocation');
    expect(resolved.invocation.argv[2]).toContain(executable);
    expect(resolved.invocation.argv[2]).toContain('run');
  });

  it.each([
    {
      name: 'cmd',
      shellProfile: {
        ...powershellProfile,
        family: 'windows-cmd' as const,
        executable: 'C:\\Windows\\System32\\cmd.exe',
        commandArgs: ['/d', '/s', '/c'],
      },
    },
    { name: 'PowerShell', shellProfile: powershellProfile },
  ])('preserves a $name cmd shim when shell setup wraps it', ({ shellProfile }) => {
    const shim = 'C:\\Program Files\\Provider\\provider.cmd';
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: shim, args: ['run'] },
        shellSetup: '$env:COREPACK_HOME = "C:\\Corepack"',
        shellProfile,
      },
      fileExists: (candidate) => candidate === shim,
    });

    if (shellProfile.family === 'powershell') {
      expect(resolved.invocation).toMatchObject({
        kind: 'argv',
        executable: shellProfile.executable,
      });
      if (resolved.invocation.kind !== 'argv') throw new Error('expected argv invocation');
      expect(resolved.invocation.argv[2]).toContain(
        "& 'C:\\Program Files\\Provider\\provider.cmd' run"
      );
      expect(resolved.invocation.argv[2]).not.toContain('/d /s /c');
    } else {
      expect(resolved.invocation).toMatchObject({
        executable: shellProfile.executable,
      });
      expect(JSON.stringify(resolved.invocation)).toContain(shim.replaceAll('\\', '\\\\'));
      expect(JSON.stringify(resolved.invocation)).toContain('run');
    }
  });

  it('quotes a cmd shim path once when shell setup wraps it', () => {
    const shim = 'C:\\Program Files\\Provider\\provider.cmd';
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: shim, args: ['hello world', '100%'] },
        shellSetup: 'set READY=1',
        shellProfile: {
          ...powershellProfile,
          family: 'windows-cmd',
          executable: 'C:\\Windows\\System32\\cmd.exe',
          commandArgs: ['/d', '/s', '/c'],
        },
      },
      fileExists: (candidate) => candidate === shim,
    });

    expect(resolved.invocation.kind).toBe('windows-command-line');
    if (resolved.invocation.kind !== 'windows-command-line') throw new Error('expected cmd');
    expect(resolved.invocation.rawArguments).toContain('set READY=1 &&');
    expect(resolved.invocation.rawArguments).toContain(
      '"C:\\Program Files\\Provider\\provider.cmd"'
    );
    expect(resolved.invocation.rawArguments).not.toContain('\"\"C:\\Program Files');
    expect(resolved.invocation.rawArguments).toContain('hello world');
    expect(resolved.invocation.rawArguments).toContain('100^^^%');
  });

  it('runs setup and a command in the selected Windows PowerShell profile', () => {
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: {},
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'shell-line', commandLine: 'pnpm install' },
        shellSetup: '$env:COREPACK_HOME = "C:\\Corepack"',
        shellProfile: powershellProfile,
      },
    });

    expect(resolved).toEqual({
      invocation: {
        kind: 'argv',
        executable: powershellProfile.executable,
        argv: [
          '-NoLogo',
          '-Command',
          '$env:COREPACK_HOME = "C:\\Corepack"\nif ($?) {\npnpm install\n}',
        ],
      },
      cwd: 'C:\\workspace',
      env: { NoDefaultCurrentDirectoryInExePath: '1' },
      warnings: [],
    });
  });

  it.each([
    {
      name: 'cmd',
      platform: 'win32' as const,
      executable: 'C:\\Windows\\System32\\cmd.exe',
      family: 'windows-cmd' as const,
      commandArgs: ['/d', '/s', '/c'],
    },
    {
      name: 'Windows PowerShell',
      platform: 'win32' as const,
      executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      family: 'powershell' as const,
      commandArgs: ['-NoProfile', '-Command'],
    },
    {
      name: 'pwsh',
      platform: 'win32' as const,
      executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      family: 'powershell' as const,
      commandArgs: ['-NoProfile', '-Command'],
    },
    {
      name: 'WSL',
      platform: 'win32' as const,
      executable: 'C:\\Windows\\System32\\wsl.exe',
      family: 'wsl' as const,
      commandArgs: ['--exec', 'sh', '-lc'],
    },
    {
      name: 'POSIX',
      platform: 'linux' as const,
      executable: '/bin/sh',
      family: 'posix' as const,
      commandArgs: ['-c'],
    },
    {
      name: 'csh',
      platform: 'linux' as const,
      executable: '/bin/csh',
      family: 'csh' as const,
      commandArgs: ['-c'],
    },
  ])('uses the declared $name profile for shell-line commands', (entry) => {
    const resolved = resolveLocalPtySpawn({
      platform: entry.platform,
      env: {},
      intent: {
        kind: 'run-command',
        cwd: entry.platform === 'win32' ? 'C:\\workspace' : '/workspace',
        command: { kind: 'shell-line', commandLine: 'echo ready' },
        shellProfile: {
          id: 'target-default',
          resolvedShellId: entry.family === 'csh' ? 'csh' : 'sh',
          resolvedFromSystem: false,
          executable: entry.executable,
          family: entry.family,
          interactiveArgs: [],
          commandArgs: entry.commandArgs,
        },
      },
    });

    expect(resolved.invocation.executable).toBe(entry.executable);
    if (resolved.invocation.kind === 'windows-command-line') {
      expect(resolved.invocation.rawArguments).toBe(`${entry.commandArgs.join(' ')} echo ready`);
    } else {
      expect(resolved.invocation.argv.slice(0, entry.commandArgs.length)).toEqual(
        entry.commandArgs
      );
    }
  });
});
