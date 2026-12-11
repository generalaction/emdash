import { readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { createBoundExec, ExecError } from '@emdash/core/services/exec/api';
import { err, ok, type Result } from '@emdash/shared';

type Command = { text: string; separator: '\0' | ' '; cwd?: () => string };
export type ReadDaemonCommand = (pid: number, timeoutMs: number) => Promise<Command | null>;

async function readCommand(pid: number, timeoutMs: number): Promise<Command | null> {
  if (process.platform === 'linux') {
    const path = `/proc/${pid}/cmdline`;
    try {
      if (statSync(path).uid !== process.geteuid!()) return null;
      return {
        text: readFileSync(path, 'utf8').replace(/\0$/, ''),
        separator: '\0',
        cwd: () => readlinkSync(`/proc/${pid}/cwd`),
      };
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ESRCH') throw error;
      // Distinguish a gone target from a host without a working procfs.
      readFileSync('/proc/self/cmdline');
      return null;
    }
  }
  if (process.platform !== 'darwin') throw new Error('Unsupported platform');
  const ps = createBoundExec({ file: '/bin/ps', cwd: '/' });
  try {
    const { stdout } = await ps.exec(['-ww', '-o', 'uid=', '-o', 'args=', '-p', String(pid)], {
      timeoutMs,
    });
    const row = /^\s*(\d+)\s+([^\n]+)\n?$/.exec(stdout);
    if (!row) throw new Error('Unreadable ps output');
    return Number(row[1]) === process.geteuid!() ? { text: row[2]!, separator: ' ' } : null;
  } catch (error) {
    if (error instanceof ExecError && error.exitCode === 1 && !error.stderr.trim()) return null;
    throw error;
  }
}

export async function isDaemonForSocket(
  pid: number,
  socketPath: string,
  read: ReadDaemonCommand = readCommand,
  timeoutMs = 500,
  realpath: (path: string) => string = realpathSync
): Promise<Result<boolean, { type: 'identity'; message: string }>> {
  try {
    const command = await read(pid, Math.max(1, Math.min(500, timeoutMs)));
    if (!command) return ok(false);
    const { text, separator: sep } = command;
    if (!text) throw new Error('Empty command line');
    const physical = (path: string) => {
      try {
        return realpath(path);
      } catch {
        return path;
      }
    };
    const same = (a: string, b: string) => a === b || physical(a) === physical(b);
    const absolute = (path: string) => {
      if (isAbsolute(path)) return path;
      if (!command.cwd) throw new Error('Unknown foreground server cwd');
      return `${command.cwd()}/${path}`;
    };
    // Work back from the socket option so a space inside a ps path isn't an argv boundary.
    const tail = new RegExp(
      `(?:${sep}serve)?${sep}--socket(?:-path)?(?:[=${sep}]([^\\0]+))?$`,
      's'
    ).exec(text);
    const launch = tail ? text.slice(0, tail.index) : text.replace(new RegExp(`${sep}serve$`), '');
    const node =
      (sep === ' ' && /^(\/.*?\/node)(?= )/.exec(launch)?.[1]) || launch.split(sep, 1)[0]!;
    const executable = isAbsolute(node)
      ? node
      : command.cwd && node.includes('/')
        ? absolute(node)
        : undefined;
    const entries: string[] = [];
    if ((node === 'node' || (executable && same(executable, process.execPath))) && process.argv[1])
      entries.push(process.argv[1]);
    // current can already point at the new release while the old bundled Node is still alive.
    const root = join(homedir(), '.emdash/workspace-server');
    const installed = /^(.*)\/(versions\/\d+\.\d+\.\d+[\w.+-]*|current)\/node$/.exec(
      executable ? physical(executable) : ''
    );
    if (installed && same(installed[1]!, root)) {
      // An old version may be gone: neither its physical nor its logical entry can be resolved.
      for (const dir of [root, installed[1]!]) {
        entries.push(
          join(dir, installed[2]!, 'dist/index.mjs'),
          join(dir, 'current/dist/index.mjs')
        );
      }
    }
    const script = nodeEntrypoint(launch.slice(node.length + 1), sep);
    const recognized =
      script &&
      !script.includes('\0') &&
      (isAbsolute(script) || command.cwd) &&
      entries.some((entry) => same(entry, absolute(script)));
    // An opaque launcher is ambiguous only if it explicitly claims *this* socket.
    const claimed = recognized
      ? tail?.[1]
      : new RegExp(`(?:^|${sep})serve${sep}--socket(?:-path)?[=${sep}]([^\\0]+)`, 's').exec(
          text
        )?.[1];
    if (!claimed) {
      if (recognized) throw new Error('Socket path is implicit');
      return ok(false);
    }
    if (!recognized && !isAbsolute(claimed) && !command.cwd && claimed !== socketPath)
      return ok(false);
    const path = absolute(claimed);
    // For an unlinked socket we can still resolve the containing directory.
    const matches =
      same(path, socketPath) ||
      (basename(path) === basename(socketPath) && same(dirname(path), dirname(socketPath)));
    if (matches && !recognized) throw new Error('Unrecognized serve launcher');
    return ok(matches);
  } catch (error) {
    return err({
      type: 'identity',
      message: `Cannot verify workspace daemon pid ${pid}; check the process before continuing: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

// Only consume Node options with known arity, never an intervening script or an eval command.
// Unknown options leave the launcher unverified. In particular --require/--import need a value.
function nodeEntrypoint(args: string, sep: string): string {
  const toggle =
    /^--(?:enable-source-maps|trace-warnings|trace-uncaught|no-warnings|inspect(?:-brk)?(?:=.*)?)$/;
  const withValue =
    /^(?:--(?:require|import|loader|experimental-loader|conditions|max-old-space-size)|-r|-C)(?:=.*)?$/;
  while (args.startsWith('-')) {
    const end = args.indexOf(sep);
    if (end < 0) return '';
    const flag = args.slice(0, end);
    args = args.slice(end + 1);
    if (flag === '--') break;
    if (toggle.test(flag)) continue;
    if (!withValue.test(flag)) return '';
    if (!flag.includes('=')) {
      const valueEnd = args.indexOf(sep);
      if (valueEnd < 0) return '';
      args = args.slice(valueEnd + 1);
    }
  }
  return args;
}
