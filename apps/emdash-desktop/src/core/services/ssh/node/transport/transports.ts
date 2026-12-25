import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { statSync } from 'node:fs';
import { Duplex, type Readable, type Writable } from 'node:stream';
import {
  ProcessTreeTerminator,
  isFullyQualifiedWindowsPath,
  planExecutableLaunch,
  withWindowsSafeExeSearchEnv,
  type ProcessTreeTerminatorOptions,
} from '@emdash/core/primitives/exec/node';

function getWindowsEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  return Object.entries(env).find(
    ([name, value]) => name.toLowerCase() === lower && value !== undefined
  )?.[1];
}

type SshChild = ChildProcessByStdio<Writable, Readable, Readable>;

export interface ProxyTokens {
  host: string;
  port: number;
  username: string;
  originalHost?: string;
}

export interface TransportResult {
  sock: Duplex;
  cleanup: () => void;
  process: SshChild;
  debugLogs: string[];
}

export type SpawnProcess = (
  command: string,
  args: string[],
  options: {
    shell?: boolean;
    stdio: ['pipe', 'pipe', 'pipe'];
    windowsHide: boolean;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  }
) => SshChild;

function windowsSshExecutable(): string {
  const planned = planExecutableLaunch({
    platform: 'win32',
    command: 'ssh',
    args: [],
    env: process.env,
  });
  if (planned.diagnostics.length === 0 && planned.invocation.kind === 'argv') {
    return planned.invocation.executable;
  }
  const root = getWindowsEnvValue(process.env, 'SystemRoot');
  const systemRoot = root && isFullyQualifiedWindowsPath(root) ? root : 'C:\\Windows';
  const fallback = `${systemRoot}\\System32\\OpenSSH\\ssh.exe`;
  return safeStatFileExists(fallback)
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

function windowsSpawnOptions(): { cwd?: string; env?: NodeJS.ProcessEnv } {
  if (process.platform !== 'win32') return {};
  const root = getWindowsEnvValue(process.env, 'SystemRoot');
  return {
    cwd: root && isFullyQualifiedWindowsPath(root) ? root : 'C:\\Windows',
    env: withWindowsSafeExeSearchEnv(process.env, 'win32'),
  };
}

type TerminableProcess = {
  pid?: number;
  exitCode: number | null;
  signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): boolean;
};

type TimerApi = {
  setTimeout(callback: () => void, ms: number): { unref?: () => void };
};

const DEFAULT_SSH_ARGS = [
  '-o',
  'BatchMode=yes',
  '-o',
  'ControlMaster=no',
  '-o',
  'ControlPath=none',
];

const SAFE_HOSTNAME = /^[a-zA-Z0-9._\-[\]:]+$/;
const SAFE_USERNAME = /^[a-zA-Z0-9._\-@]+$/;
const SAFE_SSH_ALIAS = /^[A-Za-z0-9._@%+:/[\]-]+$/;
const MAX_DEBUG_LOG_LINES = 64;
const SILENT_PROXY_HINT =
  'Proxy sent no data before the connection closed. Proxies run without a terminal, so one ' +
  'waiting for a password or host-key confirmation cannot be answered; use key or agent ' +
  'authentication and accept new host keys from a terminal first.';

const windowsTreeTerminators = new WeakMap<TerminableProcess, ProcessTreeTerminator>();

function hasExited(child: TerminableProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export function terminateProxyChild(
  child: TerminableProcess,
  timerApi: TimerApi = { setTimeout },
  options: Pick<ProcessTreeTerminatorOptions, 'platform' | 'taskkill'> = {}
): void {
  if (hasExited(child)) return;
  if ((options.platform ?? process.platform) === 'win32') {
    // Windows signals end only the direct child, but a ProxyCommand runs under cmd.exe and
    // earlier ProxyJump hops are nested ssh.exe processes. One blocked on a hidden prompt never
    // notices its parent is gone, so kill the whole tree.
    let terminator = windowsTreeTerminators.get(child);
    if (!terminator) {
      terminator = new ProcessTreeTerminator(
        {
          pid: child.pid,
          isExited: () => hasExited(child),
          kill: (signal) => {
            child.kill(signal);
          },
        },
        options
      );
      windowsTreeTerminators.set(child, terminator);
    }
    void terminator.terminate('SIGKILL');
    return;
  }
  child.kill('SIGTERM');
  const timer = timerApi.setTimeout(() => {
    if (!hasExited(child)) child.kill('SIGKILL');
  }, 3_000);
  timer.unref?.();
}

export function childToDuplex(child: SshChild): Duplex {
  const duplex = new Duplex({
    allowHalfOpen: true,
    read() {
      child.stdout.resume();
    },
    write(chunk: Buffer, _encoding, callback) {
      child.stdin.write(chunk, (error) => callback(error ?? undefined));
    },
    final(callback) {
      child.stdin.end(callback);
    },
    destroy(error, callback) {
      terminateProxyChild(child);
      callback(error);
    },
  });

  child.stdout.on('data', (chunk: Buffer) => {
    if (!duplex.push(chunk)) child.stdout.pause();
  });
  child.stdout.once('end', () => duplex.push(null));
  child.stdout.once('error', (error) => duplex.destroy(error));
  child.stdin.once('error', (error) => {
    if ((error as NodeJS.ErrnoException).code !== 'EPIPE') {
      duplex.destroy(error);
    }
  });
  child.once('error', (error) => duplex.destroy(error));
  child.once('close', (code, signal) => {
    if (duplex.destroyed || code === 0) return;
    const reason = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
    duplex.destroy(new Error(`Proxy process exited with ${reason}`));
  });

  return duplex;
}

function parseJumpSpec(spec: string): { user?: string; host: string; port?: number } {
  let rest = spec.trim();
  let user: string | undefined;
  const atIndex = rest.lastIndexOf('@');
  if (atIndex !== -1) {
    user = rest.slice(0, atIndex);
    rest = rest.slice(atIndex + 1);
  }

  if (rest.startsWith('[')) {
    const bracketEnd = rest.indexOf(']');
    if (bracketEnd !== -1) {
      const host = rest.slice(0, bracketEnd + 1);
      const suffix = rest.slice(bracketEnd + 1);
      if (suffix.startsWith(':')) {
        const port = Number.parseInt(suffix.slice(1), 10);
        return Number.isFinite(port) ? { user, host, port } : { user, host };
      }
      return { user, host };
    }
  }

  const colonIndex = rest.lastIndexOf(':');
  if (colonIndex > 0) {
    const port = Number.parseInt(rest.slice(colonIndex + 1), 10);
    if (Number.isFinite(port)) {
      return { user, host: rest.slice(0, colonIndex), port };
    }
  }

  return { user, host: rest };
}

function validateJumpHost(
  jump: { user?: string; host: string; port?: number },
  rawSpec: string
): void {
  if (!jump.host || jump.host.startsWith('-') || !SAFE_SSH_ALIAS.test(jump.host)) {
    throw new Error(`Invalid ProxyJump host: ${rawSpec}`);
  }
  if (
    jump.user !== undefined &&
    (!jump.user || jump.user.startsWith('-') || !SAFE_USERNAME.test(jump.user))
  ) {
    throw new Error(`Invalid ProxyJump user: ${rawSpec}`);
  }
  if (
    jump.port !== undefined &&
    (!Number.isInteger(jump.port) || jump.port <= 0 || jump.port > 65_535)
  ) {
    throw new Error(`Invalid ProxyJump port: ${rawSpec}`);
  }
}

export function buildProxyJumpArgs(jumpSpec: string, destHost: string, destPort: number): string[] {
  const jumps = jumpSpec
    .split(',')
    .map((jump) => jump.trim())
    .filter(Boolean);
  if (jumps.length === 0) {
    throw new Error('ProxyJump is empty');
  }

  for (const jump of jumps) {
    validateJumpHost(parseJumpSpec(jump), jump);
  }

  const precedingJumps = jumps.slice(0, -1);
  const last = parseJumpSpec(jumps[jumps.length - 1]!);
  const args = [...DEFAULT_SSH_ARGS];

  if (precedingJumps.length > 0) {
    args.push('-J', precedingJumps.join(','));
  }
  if (last.port !== undefined) {
    args.push('-p', String(last.port));
  }
  const targetHost =
    destHost.includes(':') && !destHost.startsWith('[') ? `[${destHost}]` : destHost;
  args.push('-W', `${targetHost}:${destPort}`);
  args.push(last.user ? `${last.user}@${last.host}` : last.host);
  return args;
}

export function expandProxyCommandTokens(command: string, tokens: ProxyTokens): string {
  if (!SAFE_HOSTNAME.test(tokens.host)) {
    throw new Error(`Resolved hostname contains unsafe characters: ${tokens.host}`);
  }
  if (!SAFE_USERNAME.test(tokens.username)) {
    throw new Error(`Resolved username contains unsafe characters: ${tokens.username}`);
  }
  if (!Number.isInteger(tokens.port) || tokens.port <= 0) {
    throw new Error(`Resolved port is invalid: ${tokens.port}`);
  }
  if (
    tokens.originalHost !== undefined &&
    (tokens.originalHost.startsWith('-') || !SAFE_SSH_ALIAS.test(tokens.originalHost))
  ) {
    throw new Error(`Original host contains unsafe characters: ${tokens.originalHost}`);
  }

  return command
    .replace(/%%/g, '\0')
    .replace(/%([A-Za-z])/g, (_match, token: string) => {
      switch (token) {
        case 'h':
          return tokens.host;
        case 'p':
          return String(tokens.port);
        case 'r':
          return tokens.username;
        case 'n':
          return tokens.originalHost ?? tokens.host;
        default:
          return '';
      }
    })
    .replace(/\0/g, '%');
}

function createTransport(child: SshChild): TransportResult {
  const debugLogs: string[] = [];
  const sock = childToDuplex(child);
  let cleanedUp = false;
  let receivedData = false;

  child.stdout.once('data', () => {
    receivedData = true;
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    const lines = chunk
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    debugLogs.push(...lines);
    if (debugLogs.length > MAX_DEBUG_LOG_LINES) {
      debugLogs.splice(0, debugLogs.length - MAX_DEBUG_LOG_LINES);
    }
  });

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (!receivedData && !child.stdout.readableEnded && !hasExited(child)) {
      debugLogs.push(SILENT_PROXY_HINT);
    }
    sock.destroy();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    terminateProxyChild(child);
  };

  return { sock, cleanup, process: child, debugLogs };
}

/**
 * Proxies are background processes with piped stdio that live as long as the connection, so they
 * run with `windowsHide`; otherwise Windows gives each one a console window. Nobody can answer
 * their prompts: ProxyJump passes BatchMode, but OpenSSH does not forward it to earlier hops, and
 * on Windows a hop or ProxyCommand that prompts anyway waits until the connection times out.
 */
export function spawnProxyJump(
  jumpSpec: string,
  destHost: string,
  destPort: number,
  spawnProcess: SpawnProcess = spawn as SpawnProcess
): TransportResult {
  const args = buildProxyJumpArgs(jumpSpec, destHost, destPort);
  return createTransport(
    spawnProcess(process.platform === 'win32' ? windowsSshExecutable() : 'ssh', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...windowsSpawnOptions(),
    })
  );
}

export function spawnProxyCommand(
  command: string,
  tokens: ProxyTokens,
  spawnProcess: SpawnProcess = spawn as SpawnProcess
): TransportResult {
  return spawnProxyCommandWithShell(command, tokens, spawnProcess);
}

export function spawnProxyCommandWithShell(
  command: string,
  tokens: ProxyTokens,
  spawnProcess: SpawnProcess = spawn as SpawnProcess
): TransportResult {
  const expanded = expandProxyCommandTokens(command, tokens);
  return createTransport(
    spawnProcess(expanded, [], {
      shell: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...windowsSpawnOptions(),
    })
  );
}
