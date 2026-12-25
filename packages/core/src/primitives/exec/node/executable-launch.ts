import { statSync } from 'node:fs';
import path from 'node:path';
import { getWindowsEnvValue } from '#primitives/agent-env/api';
import { formatWindowsBatchCommandLine, type NativeInvocation } from '#primitives/exec/api';

export type ExecutableLaunchDiagnostic = {
  type: 'command-not-found';
  command: string;
};

export type ExecutableShellProfile = {
  family: 'posix' | 'csh' | 'windows-cmd' | 'powershell' | 'wsl';
  executable: string;
};

export type ExecutableLaunchPlan = {
  invocation: NativeInvocation;
  cwd: string | undefined;
  diagnostics: ExecutableLaunchDiagnostic[];
  resolvedExecutable?: string;
};

export type ChildProcessLaunch = {
  executable: string;
  args: string[];
  windowsVerbatimArguments: boolean;
};

export type FileExists = (candidate: string) => boolean;

export type PlanExecutableLaunchOptions = {
  platform: NodeJS.Platform;
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: Readonly<NodeJS.ProcessEnv>;
  shellProfile?: ExecutableShellProfile;
  fileExists?: FileExists;
};

export function planExecutableLaunch({
  platform,
  command,
  args,
  cwd,
  env = process.env,
  shellProfile,
  fileExists = safeStatFileExists,
}: PlanExecutableLaunchOptions): ExecutableLaunchPlan {
  if (platform !== 'win32') return directPlan(command, args, cwd);

  const resolved = resolveWindowsExecutable(command, cwd, env, fileExists);
  const executable = resolved.path;
  const diagnostics: ExecutableLaunchDiagnostic[] = resolved.found
    ? []
    : [{ type: 'command-not-found', command }];
  const extension = path.win32.extname(executable).toLowerCase();

  if (!resolved.found && extension !== '.cmd' && extension !== '.bat') {
    return {
      ...directPlan(command, args, cwd),
      diagnostics,
    };
  }

  if (extension === '.cmd' || extension === '.bat') {
    const commandLine = formatWindowsBatchCommandLine({ command: executable, args: [...args] });
    return {
      invocation: {
        kind: 'windows-command-line',
        executable: resolveCmdExecutable(env),
        rawArguments: `/e:ON /v:OFF /d /c ${wrapCmdExeCommandLine(commandLine)}`,
      },
      cwd,
      diagnostics,
      resolvedExecutable: executable,
    };
  }

  if (extension === '.ps1') {
    const selectedPowerShell = shellProfile?.family === 'powershell' ? shellProfile : undefined;
    return {
      invocation: {
        kind: 'argv',
        executable: selectedPowerShell?.executable ?? resolveWindowsPowerShell(env, fileExists),
        argv: [
          selectedPowerShell ? '-NoLogo' : '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          executable,
          ...args,
        ],
      },
      cwd,
      diagnostics,
    };
  }

  return {
    ...directPlan(executable, args, cwd),
    diagnostics,
  };
}

function directPlan(
  executable: string,
  args: readonly string[],
  cwd: string | undefined
): ExecutableLaunchPlan {
  return {
    invocation: { kind: 'argv', executable, argv: [...args] },
    cwd,
    diagnostics: [],
  };
}

export function toChildProcessLaunch(invocation: NativeInvocation): ChildProcessLaunch {
  switch (invocation.kind) {
    case 'argv':
      return {
        executable: invocation.executable,
        args: [...invocation.argv],
        windowsVerbatimArguments: false,
      };
    case 'windows-command-line':
      return {
        executable: invocation.executable,
        args: [invocation.rawArguments],
        windowsVerbatimArguments: true,
      };
  }
}

function resolveWindowsExecutable(
  command: string,
  cwd: string | undefined,
  env: Readonly<NodeJS.ProcessEnv>,
  fileExists: FileExists
): { path: string; found: boolean } {
  const hasSeparator = command.includes('\\') || command.includes('/');
  const isExplicitPath = hasSeparator || /^[A-Za-z]:/.test(command);
  const resolutionCwd = cwd ?? process.cwd();
  const pathCandidates = isExplicitPath
    ? [path.win32.isAbsolute(command) ? command : path.win32.resolve(resolutionCwd, command)]
    : windowsPathDirs(env).map((dir) => path.win32.join(dir, command));
  const hasExtension = path.win32.extname(command).length > 0;
  const extensions = hasExtension ? [''] : [...windowsPathExtensions(env), ''];

  for (const base of pathCandidates) {
    for (const extension of extensions) {
      const candidate = `${base}${extension}`;
      try {
        if (fileExists(candidate)) return { path: candidate, found: true };
      } catch {
        // A denied directory should not prevent searching later PATH entries.
      }
    }
  }

  if (isExplicitPath && !path.win32.isAbsolute(command)) {
    return { path: path.win32.resolve(resolutionCwd, command), found: false };
  }
  return { path: command, found: false };
}

function windowsPathDirs(env: Readonly<NodeJS.ProcessEnv>): string[] {
  return (getWindowsEnvValue(env, 'PATH') ?? '')
    .split(path.win32.delimiter)
    .map(stripSurroundingDoubleQuotes)
    .filter(isFullyQualifiedWindowsPath);
}

export function isFullyQualifiedWindowsPath(value: string): boolean {
  return path.win32.isAbsolute(value) && path.win32.parse(value).root.length > 1;
}

export function withWindowsSafeExeSearchEnv(
  env: Readonly<NodeJS.ProcessEnv> | undefined,
  platform: NodeJS.Platform
): Record<string, string> {
  const safe: Record<string, string> = {};
  let pathCopied = false;
  for (const [key, value] of Object.entries(env ?? process.env)) {
    if (key.toLowerCase() === 'nodefaultcurrentdirectoryinexepath') continue;
    if (value === undefined) continue;
    if (platform === 'win32' && key.toLowerCase() === 'path') {
      if (pathCopied) continue;
      pathCopied = true;
      safe[key] = sanitizeWindowsPath(value);
    } else {
      safe[key] = value;
    }
  }
  if (platform === 'win32') safe.NoDefaultCurrentDirectoryInExePath = '1';
  return safe;
}

function safeStatFileExists(candidate: string): boolean {
  try {
    return statSync(candidate, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function sanitizeWindowsPath(value: string): string {
  return value
    .split(path.win32.delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => isFullyQualifiedWindowsPath(stripSurroundingDoubleQuotes(segment)))
    .join(path.win32.delimiter);
}

function windowsPathExtensions(env: Readonly<NodeJS.ProcessEnv>): string[] {
  const raw = getWindowsEnvValue(env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
  return raw
    .split(';')
    .map((extension) => extension.trim())
    .filter(Boolean)
    .map((extension) => (extension.startsWith('.') ? extension : `.${extension}`));
}

export function resolveCmdExecutable(
  env: Readonly<NodeJS.ProcessEnv>,
  hostPlatform: NodeJS.Platform = process.platform
): string {
  const comSpec = getWindowsEnvValue(env, 'ComSpec');
  const normalizedComSpec = comSpec ? stripSurroundingDoubleQuotes(comSpec) : undefined;
  if (
    normalizedComSpec &&
    (isFullyQualifiedWindowsPath(normalizedComSpec) ||
      (hostPlatform !== 'win32' && path.posix.isAbsolute(normalizedComSpec)))
  ) {
    return normalizedComSpec;
  }
  const systemRoot = getWindowsEnvValue(env, 'SystemRoot') ?? getWindowsEnvValue(env, 'windir');
  if (systemRoot && isFullyQualifiedWindowsPath(systemRoot)) {
    return path.win32.join(systemRoot, 'System32', 'cmd.exe');
  }
  return 'C:\\Windows\\System32\\cmd.exe';
}

function resolveWindowsPowerShell(
  env: Readonly<NodeJS.ProcessEnv>,
  fileExists: FileExists
): string {
  const systemRoot = getWindowsEnvValue(env, 'SystemRoot') ?? getWindowsEnvValue(env, 'windir');
  const systemPowerShell =
    systemRoot && isFullyQualifiedWindowsPath(systemRoot)
      ? path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      : undefined;
  if (systemPowerShell && fileExists(systemPowerShell)) return systemPowerShell;
  const resolved = resolveWindowsExecutable('powershell.exe', undefined, env, fileExists);
  return resolved.found ? resolved.path : 'powershell.exe';
}

function stripSurroundingDoubleQuotes(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed;
}

export function wrapCmdExeCommandLine(commandLine: string): string {
  return commandLine.startsWith('"') ? `"${commandLine}"` : commandLine;
}
