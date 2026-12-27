import {
  assertFitsOneArgument,
  formatCommandLine,
  formatPowerShellBatchCommandLine,
  formatPowerShellNativeCommandLine,
  formatWindowsBatchCommandLine,
  formatWindowsCmdSetupCommandLine,
  formatPosixTrampoline,
  UnquotableShellArgumentError,
  type CommandSpec,
  type NativeInvocation,
} from '#primitives/exec/api';
import {
  planExecutableLaunch,
  planShellLaunch,
  resolveCmdExecutable,
  withWindowsSafeExeSearchEnv,
  type FileExists,
} from '#primitives/exec/node';
import { terminalShellBasename, terminalShellFamily } from '#primitives/terminal-shell/api';
import { buildTmuxShellLine } from './tmux-commands';

export type ResolvedPtyShellProfile = {
  id: string;
  resolvedShellId: string;
  resolvedFromSystem: boolean;
  executable: string;
  available?: true;
  family: 'posix' | 'csh' | 'windows-cmd' | 'powershell' | 'wsl';
  interactiveArgs: string[];
  commandArgs: string[];
  envCaptureArgs?: string[];
};

export type PtySpawnIntent =
  | {
      kind: 'interactive-shell';
      cwd: string;
      shellProfile?: ResolvedPtyShellProfile;
      shellSetup?: string;
      tmux?: { name: string; identity?: string };
    }
  | {
      kind: 'run-command';
      cwd: string;
      command: CommandSpec;
      shellProfile?: ResolvedPtyShellProfile;
      shellSetup?: string;
      tmux?: { name: string; identity?: string };
    };

export type LocalPtySpawnWarning = 'tmux_unsupported_on_windows';

export type ResolvedLocalPtySpawn = {
  invocation: NativeInvocation;
  cwd: string;
  /** The environment to spawn the invocation with. */
  env: Record<string, string>;
  warnings: LocalPtySpawnWarning[];
};

type ResolvedPlatformSpawn = Omit<ResolvedLocalPtySpawn, 'env'>;

function argvInvocation(executable: string, argv: readonly string[]): NativeInvocation {
  return { kind: 'argv', executable, argv: [...argv] };
}

function windowsCommandLineInvocation(
  executable: string,
  argumentPrefix: readonly string[],
  commandLine: string
): NativeInvocation {
  return {
    kind: 'windows-command-line',
    executable,
    rawArguments: [...argumentPrefix, wrapCmdExeCommandLine(commandLine)].join(' '),
  };
}

function getPosixShell(env: NodeJS.ProcessEnv): string {
  return env.SHELL || '/bin/sh';
}

function getWindowsShell(env: NodeJS.ProcessEnv): string {
  return resolveCmdExecutable(env);
}

function getResolvedShell(intent: PtySpawnIntent, env: NodeJS.ProcessEnv): string {
  return intent.shellProfile?.executable ?? getPosixShell(env);
}

function getInteractiveArgs(intent: PtySpawnIntent): string[] {
  return intent.shellProfile?.interactiveArgs ?? ['-il'];
}

function getCommandArgs(intent: PtySpawnIntent): string[] {
  return intent.shellProfile?.commandArgs ?? ['-c'];
}

function getSetupWrapperArgs(intent: PtySpawnIntent): string[] {
  if (!intent.shellProfile) return ['-c'];
  switch (intent.shellProfile.family) {
    case 'posix':
    case 'csh':
      return ['-c'];
    case 'windows-cmd':
    case 'powershell':
    case 'wsl':
      return intent.shellProfile.commandArgs;
  }
}

function argvToPosixShellLine(intent: PtySpawnIntent, command: string, args: string[]): string {
  return formatArgvForShell({ command, args }, intent.shellProfile);
}

/** `line` prefixed with `exec`, unless it already replaces the shell itself. */
function execLine(line: string): string {
  return line.startsWith('exec ') ? line : `exec ${line}`;
}

/**
 * The argv as one line, for the profile's shell, that runs exactly that argv. When the family
 * cannot carry an argument (csh and characters beyond the BMP), the argv runs through
 * `/bin/sh` from a line every supported shell reads alike.
 */
function formatArgvForShell(
  argv: { command: string; args: string[] },
  profile: ResolvedPtyShellProfile | undefined
): string {
  const family = profile?.family === 'csh' ? 'csh' : 'posix';
  try {
    return formatCommandLine(argv, family, profile?.resolvedShellId);
  } catch (error) {
    if (family !== 'csh' || !(error instanceof UnquotableShellArgumentError)) throw error;
    return formatPosixTrampoline(`exec ${formatCommandLine(argv, 'posix')}`);
  }
}

/**
 * `line`, run once the setup succeeds. For the sh family, and WSL which runs `sh`, the setup
 * stays at the top level and ends at a newline, so a setup that ends in `;` or a comment cannot
 * swallow the line, and `set -e` and aliases behave as in a script. csh and fish keep `&&`.
 */
function afterShellSetup(
  setup: string,
  line: string,
  shell: string,
  profile: ResolvedPtyShellProfile | undefined
): string {
  const family = profile?.family ?? terminalShellFamily(shell);
  const shellId = profile?.resolvedShellId ?? terminalShellBasename(shell);
  if ((family !== 'posix' && family !== 'wsl') || shellId === 'fish') return `${setup} && ${line}`;
  return `${setup}\ncase $? in 0) ;; *) exit $? ;; esac\n${line}`;
}

function wrapCmdExeCommandLine(commandLine: string): string {
  return commandLine.startsWith('"') ? `"${commandLine}"` : commandLine;
}

function windowsWarnings(intent: PtySpawnIntent): LocalPtySpawnWarning[] {
  const warnings: LocalPtySpawnWarning[] = [];
  if (intent.tmux) warnings.push('tmux_unsupported_on_windows');
  return warnings;
}

/**
 * `|| exit&` and not `&&`, which would belong to the last part of a setup like `a || b`. No
 * space before the operator: `set NAME=value` would keep it.
 */
function cmdThen(before: string, operator: '&' | '|| exit&', after: string): string {
  if (!before) return after;
  return `${before}${operator} ${after}`;
}

/**
 * The lines as one line, because cmd drops everything after a line break. A final caret that is
 * not escaped itself continues its line; after the last line it would escape the operator, so it
 * goes too. Comments are left out because they would swallow the lines after them, and
 * indentation because cmd would strip the quotes of a first `"program"`.
 */
function joinCmdLines(lines: string): string {
  return lines
    .replace(/(?<!\^)((?:\^\^)*)\^(?:\r?\n|$)/gu, '$1')
    .split(/\r?\n/u)
    .map((line) => line.trimStart())
    .filter((line) => line && !/^@?(?:rem(?:\s|$)|::)/iu.test(line))
    .reduce((before, line) => cmdThen(before, '&', line), '');
}

function combineShellSetup(
  setup: string | undefined,
  commandLine: string,
  profile: ResolvedPtyShellProfile | undefined
): string {
  if (!setup) return commandLine;
  if (profile?.family === 'powershell') return `${setup}\nif ($?) {\n${commandLine}\n}`;
  if (!profile || profile.family === 'windows-cmd') {
    return cmdThen(joinCmdLines(setup), '|| exit&', commandLine);
  }
  return afterShellSetup(setup, commandLine, profile.executable, profile);
}

function windowsShellLineSpawn({
  commandLine,
  cwd,
  env,
  shellProfile,
  warnings,
  batchFile = false,
}: {
  commandLine: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  shellProfile: PtySpawnIntent['shellProfile'];
  warnings: LocalPtySpawnWarning[];
  batchFile?: boolean;
}): ResolvedPlatformSpawn {
  const invocation =
    batchFile && (shellProfile?.family ?? 'windows-cmd') === 'windows-cmd'
      ? {
          kind: 'windows-command-line' as const,
          executable: shellProfile?.executable ?? resolveCmdExecutable(env),
          rawArguments: `/e:ON /v:OFF /d /c ${wrapCmdExeCommandLine(commandLine)}`,
        }
      : planShellLaunch({ platform: 'win32', commandLine, env, shellProfile });
  return {
    invocation,
    cwd,
    warnings,
  };
}

function assertBalancedWindowsCmdSetup(setup: string): void {
  let quoted = false;
  for (let index = 0; index < setup.length; index += 1) {
    if (setup[index] !== '"') continue;
    let carets = 0;
    for (let cursor = index - 1; cursor >= 0 && setup[cursor] === '^'; cursor -= 1) carets += 1;
    if (!quoted && carets % 2 === 1) continue;
    quoted = !quoted;
  }
  if (quoted) {
    throw new Error('Windows cmd shell setup has unbalanced quotes');
  }
}

function resolveWindowsSpawn(
  intent: PtySpawnIntent,
  env: NodeJS.ProcessEnv,
  fileExists?: FileExists
): ResolvedPlatformSpawn {
  const warnings = windowsWarnings(intent);
  const resolvedEnv =
    intent.kind === 'run-command' ? withWindowsSafeExeSearchEnv(env, 'win32') : env;
  const shell = intent.shellProfile?.executable ?? getWindowsShell(env);

  if (intent.kind === 'interactive-shell') {
    if (intent.shellSetup) {
      const family = intent.shellProfile?.family ?? 'windows-cmd';
      if (family === 'windows-cmd') {
        return {
          invocation: windowsCommandLineInvocation(
            shell,
            ['/d', '/s', '/k'],
            joinCmdLines(intent.shellSetup)
          ),
          cwd: intent.cwd,
          warnings,
        };
      }
      if (family === 'powershell') {
        return {
          invocation: argvInvocation(shell, ['-NoExit', '-Command', intent.shellSetup]),
          cwd: intent.cwd,
          warnings,
        };
      }
      const interactiveArgs = intent.shellProfile?.interactiveArgs ?? [];
      // The setup already runs inside WSL, where `wsl.exe` does not exist.
      const reenter =
        family === 'wsl'
          ? '"${SHELL:-/bin/sh}" -l'
          : formatCommandLine(
              { command: shell, args: interactiveArgs },
              family === 'csh' ? 'csh' : 'posix'
            );
      return windowsShellLineSpawn({
        commandLine: combineShellSetup(intent.shellSetup, `exec ${reenter}`, intent.shellProfile),
        cwd: intent.cwd,
        env: resolvedEnv,
        shellProfile: intent.shellProfile,
        warnings,
      });
    }
    return {
      invocation: argvInvocation(shell, intent.shellProfile?.interactiveArgs ?? []),
      cwd: intent.cwd,
      warnings,
    };
  }

  if (intent.command.kind === 'shell-line') {
    const family = intent.shellProfile?.family ?? 'windows-cmd';
    const { commandLine } = intent.command;
    return windowsShellLineSpawn({
      commandLine: combineShellSetup(
        intent.shellSetup,
        family === 'windows-cmd' ? joinCmdLines(commandLine) : commandLine,
        intent.shellProfile
      ),
      cwd: intent.cwd,
      env: resolvedEnv,
      shellProfile: intent.shellProfile,
      warnings,
    });
  }

  const { command, args } = intent.command;
  if (intent.shellSetup) {
    const family = intent.shellProfile?.family ?? 'windows-cmd';
    if (family === 'windows-cmd') assertBalancedWindowsCmdSetup(joinCmdLines(intent.shellSetup));
    const planned = planExecutableLaunch({
      platform: 'win32',
      command,
      args,
      cwd: intent.cwd,
      env: resolvedEnv,
      shellProfile: intent.shellProfile,
      fileExists,
    });
    // A command not found before the setup runs keeps the caller's text.
    const found = planned.diagnostics.length === 0;
    const batchCommand = {
      command: found ? (planned.resolvedExecutable ?? command) : command,
      args,
    };
    const nativeCommand =
      found && planned.invocation.kind === 'argv'
        ? { command: planned.invocation.executable, args: [...planned.invocation.argv] }
        : undefined;
    const plannedCommandLine =
      family === 'windows-cmd'
        ? nativeCommand
          ? formatWindowsCmdSetupCommandLine(nativeCommand)
          : formatWindowsBatchCommandLine(batchCommand)
        : family === 'powershell' && planned.invocation.kind === 'windows-command-line'
          ? formatPowerShellBatchCommandLine(batchCommand, planned.invocation.executable)
          : family === 'powershell' && nativeCommand
            ? formatPowerShellNativeCommandLine(nativeCommand)
            : formatCommandLine(nativeCommand ?? batchCommand, family);
    const batchFile = family === 'windows-cmd';
    return windowsShellLineSpawn({
      commandLine: combineShellSetup(intent.shellSetup, plannedCommandLine, intent.shellProfile),
      cwd: intent.cwd,
      env: resolvedEnv,
      shellProfile: intent.shellProfile,
      warnings,
      batchFile,
    });
  }
  if (intent.shellProfile?.family === 'wsl') {
    return windowsShellLineSpawn({
      commandLine: argvToPosixShellLine(intent, command, args),
      cwd: intent.cwd,
      env: resolvedEnv,
      shellProfile: intent.shellProfile,
      warnings,
    });
  }

  const plan = planExecutableLaunch({
    platform: 'win32',
    command,
    args,
    cwd: intent.cwd,
    env: resolvedEnv,
    shellProfile: intent.shellProfile,
    fileExists,
  });
  return { invocation: plan.invocation, cwd: intent.cwd, warnings };
}

function resolvePosixSpawn(
  intent: PtySpawnIntent,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): ResolvedPlatformSpawn {
  const shell = getResolvedShell(intent, env);
  const interactiveArgs = getInteractiveArgs(intent);
  const commandArgs = getCommandArgs(intent);
  const setupWrapperArgs = getSetupWrapperArgs(intent);

  if (intent.kind === 'interactive-shell') {
    if (intent.shellSetup) {
      return {
        invocation: argvInvocation(shell, [
          ...setupWrapperArgs,
          afterShellSetup(
            intent.shellSetup,
            execLine(
              formatArgvForShell({ command: shell, args: interactiveArgs }, intent.shellProfile)
            ),
            shell,
            intent.shellProfile
          ),
        ]),
        cwd: intent.cwd,
        warnings: [],
      };
    }

    return {
      invocation: argvInvocation(shell, interactiveArgs),
      cwd: intent.cwd,
      warnings: [],
    };
  }

  if (
    intent.shellProfile?.family === 'powershell' ||
    intent.shellProfile?.family === 'windows-cmd' ||
    intent.shellProfile?.family === 'wsl'
  ) {
    throw new Error(
      `Cannot run POSIX shell-wrapped commands through ${intent.shellProfile.resolvedShellId}`
    );
  }

  if (intent.command.kind === 'argv' && !intent.shellSetup) {
    const plan = planExecutableLaunch({
      platform,
      command: intent.command.command,
      args: intent.command.args,
      cwd: intent.cwd,
      env,
    });
    return { invocation: plan.invocation, cwd: intent.cwd, warnings: [] };
  }

  const commandLine =
    intent.command.kind === 'shell-line'
      ? intent.command.commandLine
      : argvToPosixShellLine(intent, intent.command.command, intent.command.args);
  const fullCommandLine = intent.shellSetup
    ? afterShellSetup(intent.shellSetup, commandLine, shell, intent.shellProfile)
    : commandLine;

  return {
    invocation: planShellLaunch({
      platform,
      commandLine: fullCommandLine,
      env,
      shellProfile: {
        executable: shell,
        family: intent.shellProfile?.family ?? 'posix',
        commandArgs,
      },
    }),
    cwd: intent.cwd,
    warnings: [],
  };
}

export function resolveLocalPtySpawn({
  intent,
  platform,
  env,
  fileExists,
}: {
  intent: PtySpawnIntent;
  platform: NodeJS.Platform;
  env: Record<string, string>;
  fileExists?: FileExists;
}): ResolvedLocalPtySpawn {
  if (platform === 'win32') {
    const resolved = resolveWindowsSpawn(intent, env, fileExists);
    return {
      ...resolved,
      env: intent.kind === 'run-command' ? withWindowsSafeExeSearchEnv(env, platform) : env,
    };
  }

  const resolved = fitsLinuxArguments(resolvePosixSpawn(intent, env, platform), platform);
  if (!intent.tmux) return { ...resolved, env };
  const { invocation } = resolved;
  if (invocation.kind !== 'argv') throw new Error('tmux requires a POSIX argv invocation');

  const launch = buildTmuxShellLine(
    intent.tmux.name,
    { command: invocation.executable, args: [...invocation.argv] },
    env,
    intent.tmux.identity,
    intent.cwd
  );
  return {
    ...fitsLinuxArguments(
      { ...resolved, invocation: argvInvocation('/bin/sh', ['-c', launch.shellLine]) },
      platform
    ),
    env: launch.env,
  };
}

/**
 * Report a line too long for one argument on Linux by its size, before anything is spawned.
 */
function fitsLinuxArguments(
  resolved: ResolvedPlatformSpawn,
  platform: NodeJS.Platform
): ResolvedPlatformSpawn {
  if (platform === 'linux' && resolved.invocation.kind === 'argv') {
    for (const argument of resolved.invocation.argv) assertFitsOneArgument(argument);
  }
  return resolved;
}

export function logLocalPtySpawnWarnings(
  source: string,
  warnings: LocalPtySpawnWarning[],
  context: Record<string, string>,
  logger: { warn(message: string, context: Record<string, unknown>): void } = console
): void {
  if (warnings.length === 0) return;
  logger.warn(`${source}: local PTY platform warning`, { ...context, warnings });
}
