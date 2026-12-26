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
const cmdProfile: ResolvedPtyShellProfile = {
  ...powershellProfile,
  id: 'cmd',
  resolvedShellId: 'cmd',
  executable: 'C:\\Windows\\System32\\cmd.exe',
  family: 'windows-cmd',
  commandArgs: ['/d', '/s', '/c'],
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
        rawArguments: expect.stringMatching(/^\/e:ON \/v:OFF \/d \/c .*provider\.cmd/i),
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

  it('uses the cmd setup form for native executables, including percent neutralization', () => {
    const executable = 'C:\\Program Files\\Provider\\provider.exe';
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: executable, args: ['a b^&aaa', '%CMDCMDLINE:^=%'] },
        shellSetup: 'set READY=1',
        shellProfile: {
          ...powershellProfile,
          family: 'windows-cmd',
          executable: 'C:\\Windows\\System32\\cmd.exe',
          commandArgs: ['/d', '/s', '/c'],
        },
      },
      fileExists: (candidate) => candidate === executable,
    });

    expect(resolved.invocation).toMatchObject({
      kind: 'windows-command-line',
      rawArguments: expect.stringContaining('/e:ON /v:OFF /d /c'),
    });
    if (resolved.invocation.kind !== 'windows-command-line') throw new Error('expected cmd');
    expect(resolved.invocation.rawArguments).toContain(
      '"C:\\Program Files\\Provider\\provider.exe"'
    );
    expect(resolved.invocation.rawArguments).toContain('%%cd:~,%CMDCMDLINE:^^=%%cd:~,%');
  });

  it('neutralizes percent signs in the executable path behind cmd setup', () => {
    const executable = 'C:\\Program Files\\Provider\\%PATH%\\provider.exe';
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: executable, args: ['%CMDCMDLINE:^=%'] },
        shellSetup: 'set READY=1',
        shellProfile: cmdProfile,
      },
      fileExists: (candidate) => candidate === executable,
    });
    expect(resolved.invocation).toMatchObject({ kind: 'windows-command-line' });
    if (resolved.invocation.kind !== 'windows-command-line') throw new Error('expected cmd');
    expect(resolved.invocation.rawArguments).toContain(
      '"C:\\Program Files\\Provider\\%%cd:~,%PATH%%cd:~,%\\provider.exe"'
    );
    expect(resolved.invocation.rawArguments).toContain('%%cd:~,%CMDCMDLINE:^^=%%cd:~,%');
  });

  it('refuses a quote in the executable path behind cmd setup', () => {
    const executable = 'C:\\Program Files\\Pro"vider\\provider.exe';
    expect(() =>
      resolveLocalPtySpawn({
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        intent: {
          kind: 'run-command',
          cwd: 'C:\\workspace',
          command: { kind: 'argv', command: executable, args: [] },
          shellSetup: 'set READY=1',
          shellProfile: cmdProfile,
        },
        fileExists: (candidate) => candidate === executable,
      })
    ).toThrow('windows-cmd');
  });

  it('refuses an unbalanced cmd shell setup', () => {
    expect(() =>
      resolveLocalPtySpawn({
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        intent: {
          kind: 'run-command',
          cwd: 'C:\\workspace',
          command: { kind: 'argv', command: 'provider.exe', args: [] },
          shellSetup: 'set Q="un',
        },
        fileExists: () => true,
      })
    ).toThrow('Windows cmd shell setup has unbalanced quotes');
  });

  it('keeps unresolved commands batch-quoted only when setup is present', () => {
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: 'missing-provider', args: ['a&b'] },
        shellSetup: 'set READY=1',
      },
      fileExists: () => false,
    });
    expect(resolved.invocation).toMatchObject({
      kind: 'windows-command-line',
      rawArguments: expect.stringContaining('missing-provider'),
    });
  });

  it('uses the resolved path for a relative command found before setup changes directory', () => {
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: '.\\recv.exe', args: ['run'] },
        shellSetup: 'cd "sub dir"',
      },
      fileExists: (candidate) => candidate === 'C:\\workspace\\recv.exe',
    });
    expect(resolved.invocation).toMatchObject({ kind: 'windows-command-line' });
    if (resolved.invocation.kind !== 'windows-command-line') throw new Error('expected cmd');
    expect(resolved.invocation.rawArguments).toContain('"C:\\workspace\\recv.exe"');
    expect(resolved.invocation.rawArguments).not.toContain('".\\recv.exe"');
  });

  it('passes a missing relative command through setup unchanged', () => {
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: '.\\later.cmd', args: ['run'] },
        shellSetup: 'cd "sub dir"',
      },
      fileExists: () => false,
    });
    expect(resolved.invocation).toMatchObject({ kind: 'windows-command-line' });
    if (resolved.invocation.kind !== 'windows-command-line') throw new Error('expected cmd');
    expect(resolved.invocation.rawArguments).toContain('.\\later.cmd');
    expect(resolved.invocation.rawArguments).not.toContain('C:\\workspace\\later.cmd');
  });

  it.each([
    {
      name: 'absolute',
      command: 'C:\\w\\t3 dir\\psagent.ps1',
      expected: 'C:\\w\\t3 dir\\psagent.ps1',
    },
    { name: 'relative', command: '.\\psagent.ps1', expected: 'C:\\w\\psagent.ps1' },
  ])(
    'keeps the PowerShell wrapper for a $name ps1 command behind cmd setup',
    ({ command, expected }) => {
      const resolved = resolveLocalPtySpawn({
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        intent: {
          kind: 'run-command',
          cwd: 'C:\\w',
          command: { kind: 'argv', command, args: ['a b', 'c'] },
          shellSetup: 'set Q=1',
          shellProfile: cmdProfile,
        },
        fileExists: (candidate) => candidate === 'C:\\w\\psagent.ps1' || candidate === command,
      });
      expect(resolved.invocation).toMatchObject({ kind: 'windows-command-line' });
      if (resolved.invocation.kind !== 'windows-command-line') throw new Error('expected cmd');
      expect(resolved.invocation.rawArguments).toContain('powershell.exe');
      expect(resolved.invocation.rawArguments).toContain('-File');
      expect(resolved.invocation.rawArguments).toContain(expected);
      expect(resolved.invocation.rawArguments).toContain('a b');
    }
  );

  it('uses the resolved executable for a bare name behind cmd setup', () => {
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', Path: 'C:\\tools', PATHEXT: '.EXE' },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: 'claude', args: ['run'] },
        shellSetup: 'set Q=1',
        shellProfile: cmdProfile,
      },
      fileExists: (candidate) => candidate.toLowerCase() === 'c:\\tools\\claude.exe',
    });
    expect(resolved.invocation).toMatchObject({ kind: 'windows-command-line' });
    if (resolved.invocation.kind !== 'windows-command-line') throw new Error('expected cmd');
    expect(resolved.invocation.rawArguments.toLowerCase()).toContain('c:\\tools\\claude.exe');
  });

  it.each([
    { name: 'cmd', shellProfile: cmdProfile },
    { name: 'PowerShell', shellProfile: powershellProfile },
  ])('uses resolved .cmd paths behind a $name setup', ({ shellProfile }) => {
    const relative = '.\\direct.cmd';
    const bare = 'claude';
    const env = {
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      Path: 'C:\\tools',
      PATHEXT: '.EXE;.CMD',
    };
    const fileExists = (candidate: string) => {
      const normalized = candidate.toLowerCase();
      return normalized === 'c:\\workspace\\direct.cmd' || normalized === 'c:\\tools\\claude.cmd';
    };
    for (const [command, expected] of [
      [relative, 'C:\\workspace\\direct.cmd'],
      [bare, 'C:\\tools\\claude.cmd'],
    ] as const) {
      const resolved = resolveLocalPtySpawn({
        platform: 'win32',
        env,
        intent: {
          kind: 'run-command',
          cwd: 'C:\\workspace',
          command: { kind: 'argv', command, args: ['run'] },
          shellSetup: 'cd only',
          shellProfile,
        },
        fileExists,
      });
      expect(JSON.stringify(resolved.invocation).toLowerCase()).toContain(
        expected.replaceAll('\\', '\\\\').toLowerCase()
      );
      if (command === relative) {
        expect(JSON.stringify(resolved.invocation)).not.toContain(command.replaceAll('\\', '\\\\'));
      }
    }
  });

  it('keeps a missing relative command when a PowerShell setup changes directory', () => {
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: {},
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: { kind: 'argv', command: '.\\later.cmd', args: ['run'] },
        shellSetup: 'cd "sp ace"',
        shellProfile: powershellProfile,
      },
      fileExists: () => false,
    });
    expect(resolved.invocation).toMatchObject({
      kind: 'argv',
      executable: powershellProfile.executable,
    });
    if (resolved.invocation.kind !== 'argv') throw new Error('expected PowerShell invocation');
    expect(resolved.invocation.argv[2]).toContain('.\\later.cmd');
    expect(resolved.invocation.argv[2]).not.toContain('C:\\workspace\\later.cmd');
  });

  it('allows an interactive shell with an unbalanced cmd setup', () => {
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      intent: {
        kind: 'interactive-shell',
        cwd: 'C:\\workspace',
        shellSetup: 'aaa & set Q="un',
        shellProfile: cmdProfile,
      },
    });
    expect(resolved.invocation).toMatchObject({ kind: 'windows-command-line' });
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
      expect(resolved.invocation.argv[2]).toBe(
        '$env:COREPACK_HOME = "C:\\Corepack"\nif ($?) {\n' +
          "$PSNativeCommandArgumentPassing = 'Legacy'\n" +
          "& 'C:\\Windows\\System32\\cmd.exe' /e:ON /v:OFF /d /c " +
          `'"C:\\Program Files\\Provider\\provider.cmd" run'\n}`
      );
    } else {
      expect(resolved.invocation).toMatchObject({
        executable: shellProfile.executable,
      });
      expect(JSON.stringify(resolved.invocation)).toContain(shim.replaceAll('\\', '\\\\'));
      expect(JSON.stringify(resolved.invocation)).toContain('run');
      if (resolved.invocation.kind !== 'windows-command-line') {
        throw new Error('expected cmd invocation');
      }
      expect(resolved.invocation.rawArguments).toMatch(/^\/e:ON \/v:OFF \/d \/c /);
    }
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
