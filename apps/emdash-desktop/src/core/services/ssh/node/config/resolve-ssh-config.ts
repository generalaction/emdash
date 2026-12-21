// Canonical OpenSSH resolution via `ssh -G`. Source of truth at connect time.
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import {
  isFullyQualifiedWindowsPath,
  planExecutableLaunch,
  withWindowsSafeExeSearchEnv,
} from '@emdash/core/primitives/exec/node';

function getWindowsEnvValue(
  env: Record<string, string | undefined>,
  key: string
): string | undefined {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  return Object.entries(env).find(
    ([name, value]) => name.toLowerCase() === lower && value !== undefined
  )?.[1];
}

export interface SshConfigRunnerResult {
  stdout: string;
  stderr: string;
}

export type SshConfigRunner = (alias: string) => Promise<SshConfigRunnerResult>;

export type ResolvedAgentSocket =
  | { kind: 'socket'; path: string }
  | { kind: 'disabled' }
  | { kind: 'unset' };

export interface ResolvedSshConfig {
  hostname: string;
  user: string;
  port: number;
  identityFile: string[];
  identityAgent?: string;
  identityAgentDisabled: boolean;
  identitiesOnly: boolean;
  proxyJump?: string;
  proxyCommand?: string;
  forwardAgent: boolean;
  forwardAgentValue?: string;
  connectTimeout?: number;
  serverAliveInterval?: number;
  serverAliveCountMax?: number;
  /** `HostKeyAlias`: the name host keys are looked up under instead of the hostname. */
  hostKeyAlias?: string;
  /** `UserKnownHostsFile` entries, unexpanded (`~` allowed); the first one records new hosts. */
  userKnownHostsFile?: string[];
  /** `GlobalKnownHostsFile` entries, read-only. */
  globalKnownHostsFile?: string[];
  /** OpenSSH `AddressFamily`; absent for `any`. */
  addressFamily?: 'inet' | 'inet6';
}

export interface ResolveSshConfigOptions {
  sshPath?: string;
  runner?: SshConfigRunner;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxBuffer?: number;
}

const SSH_ALIAS_PATTERN = /^[A-Za-z0-9._@%+:/[\]-]+$/;
// How an absolute path in `ssh -G` output begins: POSIX root, home, Windows drive or share,
// or the `__PROGRAMDATA__` placeholder OpenSSH for Windows prints for its system directory.
const STARTS_ABSOLUTE_PATH = /^(?:\/|~|[A-Za-z]:[\\/]|\\\\|__PROGRAMDATA__)/;
const DEFAULT_SSH_G_TIMEOUT_MS = 10_000;
const DEFAULT_SSH_G_MAX_BUFFER = 256 * 1024;

function parseInteger(value: string): number | undefined {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function optionalString(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed && trimmed.toLowerCase() !== 'none' ? trimmed : undefined;
}

export function parseSshGOutput(output: string): ResolvedSshConfig {
  const values = new Map<string, string[]>();

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const separator = line.search(/\s/);
    if (separator === -1) continue;

    const key = line.slice(0, separator).toLowerCase();
    const value = line.slice(separator).trim();
    if (!value) continue;

    const list = values.get(key) ?? [];
    list.push(value);
    values.set(key, list);
  }

  const latest = (key: string): string | undefined => values.get(key)?.at(-1);
  const latestOptional = (key: string): string | undefined => {
    const value = latest(key);
    return value === undefined ? undefined : optionalString(value);
  };
  const latestInt = (key: string): number | undefined => {
    const value = latest(key);
    return value === undefined ? undefined : parseInteger(value);
  };

  const addressFamily = latest('addressfamily')?.trim().toLowerCase();
  const identityAgent = latest('identityagent');
  const forwardAgentValue = latest('forwardagent')?.trim();
  const normalizedForwardAgent = forwardAgentValue?.toLowerCase();
  const forwardAgent = forwardAgentValue ? normalizedForwardAgent !== 'no' : false;

  const latestPaths = (key: string): string[] | undefined => {
    const value = latest(key);
    return value === undefined ? undefined : splitKnownHostsFileList(value);
  };
  const hostKeyAlias = latestOptional('hostkeyalias');
  const userKnownHostsFile = latestPaths('userknownhostsfile');
  const globalKnownHostsFile = latestPaths('globalknownhostsfile');

  return {
    hostname: latestOptional('hostname') ?? '',
    user: latestOptional('user') ?? '',
    port: latestInt('port') ?? 22,
    identityFile: values.get('identityfile') ?? [],
    identityAgent: identityAgent === undefined ? undefined : optionalString(identityAgent),
    identityAgentDisabled: identityAgent?.trim().toLowerCase() === 'none',
    identitiesOnly: latest('identitiesonly')?.toLowerCase() === 'yes',
    proxyJump: latestOptional('proxyjump'),
    proxyCommand: latestOptional('proxycommand'),
    forwardAgent,
    forwardAgentValue:
      forwardAgentValue && normalizedForwardAgent !== 'yes' && normalizedForwardAgent !== 'no'
        ? forwardAgentValue
        : undefined,
    connectTimeout: latestInt('connecttimeout'),
    serverAliveInterval: latestInt('serveraliveinterval'),
    serverAliveCountMax: latestInt('serveralivecountmax'),
    ...(hostKeyAlias !== undefined && { hostKeyAlias }),
    ...(userKnownHostsFile !== undefined && { userKnownHostsFile }),
    ...(globalKnownHostsFile !== undefined && { globalKnownHostsFile }),
    ...(addressFamily === 'inet' || addressFamily === 'inet6' ? { addressFamily } : {}),
  };
}

/**
 * Splits a `userknownhostsfile` or `globalknownhostsfile` value from `ssh -G`. OpenSSH prints
 * the list on one line with paths already expanded, separated by single spaces and neither
 * quoted nor escaped, so a space inside a path (`C:\Users\Jane Doe`) looks like a separator.
 * One deterministic rule, with no file reads: a word that begins an absolute path (`/`, `~`,
 * `C:\`, `C:/`, `\\`, `__PROGRAMDATA__`) starts a new path, and any other word continues the
 * path before it. A relative path, or a path with a space directly followed by `/`, `~` or a
 * drive letter, therefore cannot be told apart from two paths and is read by that rule.
 * `none` as the whole value means no files.
 */
export function splitKnownHostsFileList(value: string): string[] {
  if (value.trim().toLowerCase() === 'none') return [];
  const paths: string[] = [];
  for (const word of value.trim().split(' ')) {
    if (paths.length === 0 || STARTS_ABSOLUTE_PATH.test(word)) paths.push(word);
    else paths[paths.length - 1] += ` ${word}`;
  }
  return paths.filter(Boolean);
}

export function createExecFileSshConfigRunner(
  options: {
    sshPath?: string;
    extraArgs?: string[];
    timeoutMs?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    fileExists?: (candidate: string) => boolean;
  } = {}
): SshConfigRunner {
  const sshPath = options.sshPath ?? 'ssh';
  const extraArgs = options.extraArgs ?? [];
  const timeoutMs = options.timeoutMs ?? DEFAULT_SSH_G_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? DEFAULT_SSH_G_MAX_BUFFER;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const executable =
    platform === 'win32' && isBareSshName(sshPath)
      ? resolveWindowsSshExecutable(env, options.fileExists)
      : sshPath;
  const windowsRoot = getWindowsEnvValue(env, 'SystemRoot');
  const windowsCwd =
    windowsRoot && isFullyQualifiedWindowsPath(windowsRoot) ? windowsRoot : 'C:\\Windows';

  // spawn rather than execFile: OpenSSH for Windows waits forever in `ssh -G` when its stdin is
  // a pipe, even a closed one, and execFile cannot give the child a null stdin.
  return async (alias: string) =>
    await new Promise<SshConfigRunnerResult>((resolve, reject) => {
      const child = spawn(executable, [...extraArgs, '-G', alias], {
        cwd: platform === 'win32' ? windowsCwd : undefined,
        env: platform === 'win32' ? withWindowsSafeExeSearchEnv(env, 'win32') : env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const settle = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        outcome();
      };
      // On timeout or too much output, give up at once: a `Match exec` command inherits the
      // pipes, so waiting for 'close' would wait for that command, however long it runs.
      const fail = (error: Error) =>
        settle(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          child.kill('SIGKILL');
          reject(error);
        });
      const timer = setTimeout(
        () => fail(new Error(`ssh -G timed out after ${timeoutMs}ms`)),
        timeoutMs
      );
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.length > maxBuffer) fail(new Error('ssh -G stdout maxBuffer length exceeded'));
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-maxBuffer);
      });
      // Keep the code, so a caller can tell a missing ssh (ENOENT) from a failing one.
      child.on('error', (error: NodeJS.ErrnoException) =>
        settle(() => reject(Object.assign(new Error(error.message), { code: error.code })))
      );
      child.on('close', (code) =>
        settle(() => {
          if (code !== 0) reject(new Error(stderr.trim() || `ssh -G exited with code ${code}`));
          else resolve({ stdout, stderr });
        })
      );
    });
}

function isBareSshName(value: string): boolean {
  return value.toLowerCase() === 'ssh' || value.toLowerCase() === 'ssh.exe';
}

function resolveWindowsSshExecutable(
  env: NodeJS.ProcessEnv,
  fileExists: (candidate: string) => boolean = safeStatFileExists
): string {
  const planned = planExecutableLaunch({
    platform: 'win32',
    command: 'ssh',
    args: [],
    env,
  });
  if (planned.diagnostics.length === 0 && planned.invocation.kind === 'argv') {
    return planned.invocation.executable;
  }

  const root = getWindowsEnvValue(env, 'SystemRoot');
  const systemRoot = root && isFullyQualifiedWindowsPath(root) ? root : 'C:\\Windows';
  const fallback = `${systemRoot}\\System32\\OpenSSH\\ssh.exe`;
  return fileExists(fallback)
    ? fallback
    : planned.invocation.kind === 'argv'
      ? planned.invocation.executable
      : 'ssh';
}

function safeStatFileExists(candidate: string): boolean {
  try {
    return statSync(candidate, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

function assertValidAlias(alias: string): string {
  const trimmedAlias = alias.trim();
  if (!trimmedAlias || trimmedAlias.startsWith('-') || !SSH_ALIAS_PATTERN.test(trimmedAlias)) {
    throw new Error(`Invalid SSH config alias: ${alias}`);
  }
  return trimmedAlias;
}

export async function resolveSshConfig(
  alias: string,
  options: ResolveSshConfigOptions = {}
): Promise<ResolvedSshConfig> {
  const trimmedAlias = assertValidAlias(alias);
  const runner =
    options.runner ??
    createExecFileSshConfigRunner({
      sshPath: options.sshPath,
      env: options.env,
      timeoutMs: options.timeoutMs,
      maxBuffer: options.maxBuffer,
    });
  const { stdout } = await runner(trimmedAlias);
  return parseSshGOutput(stdout);
}

export async function resolveIdentityAgentFromSshConfig(
  alias: string,
  options: ResolveSshConfigOptions = {}
): Promise<string | undefined> {
  const resolved = await resolveSshConfig(alias, options);
  return resolved.identityAgent;
}

export async function resolveIdentityAgentByAlias(
  alias: string,
  options: ResolveSshConfigOptions = {}
): Promise<string | undefined> {
  return await resolveIdentityAgentFromSshConfig(alias, options).catch(() => undefined);
}

function expandIdentityAgentPath(
  value: string,
  env: Record<string, string | undefined>
): string | undefined {
  if (value === 'SSH_AUTH_SOCK') return env.SSH_AUTH_SOCK;

  const variableOnly = value.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/);
  if (variableOnly) return env[variableOnly[1]];

  const bracedVariableOnly = value.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (bracedVariableOnly) return env[bracedVariableOnly[1]];

  return value;
}

export async function resolveAgentSocketFromSshConfig(
  alias: string,
  options: ResolveSshConfigOptions = {}
): Promise<ResolvedAgentSocket> {
  const resolved = await resolveSshConfig(alias, options);
  return resolveAgentSocketFromResolved(resolved, options.env ?? process.env);
}

export function resolveAgentSocketFromResolved(
  resolved: ResolvedSshConfig,
  env: Record<string, string | undefined>
): ResolvedAgentSocket {
  if (resolved.identityAgentDisabled) return { kind: 'disabled' };
  if (!resolved.identityAgent) return { kind: 'unset' };

  const path = expandIdentityAgentPath(resolved.identityAgent, env);
  return path ? { kind: 'socket', path } : { kind: 'unset' };
}
