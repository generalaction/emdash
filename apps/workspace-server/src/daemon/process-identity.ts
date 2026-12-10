import { existsSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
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
    } catch {
      // Gone or inaccessible target vs. a host without a working procfs.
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
  timeoutMs = 500
): Promise<Result<boolean, { type: 'identity'; message: string }>> {
  try {
    const command = await read(pid, Math.max(1, Math.min(500, timeoutMs)));
    if (!command) return ok(false);
    const { separator } = command;
    let { text } = command;
    // A foreground `node dist/index.mjs serve ...` keeps a relative script in argv.
    // start's detached child always has an absolute script, including on older releases.
    const [node, script] = text.split(separator, 2);
    if (
      (node === 'node' || node === process.execPath) &&
      script &&
      !isAbsolute(script) &&
      basename(script) === basename(process.argv[1] ?? '')
    ) {
      if (!command.cwd) throw new Error('Unknown foreground server cwd');
      const entry = realpathSync(`${command.cwd()}/${script}`);
      text = node + separator + entry + text.slice(node.length + separator.length + script.length);
    }
    // start uses process.execPath and process.argv[1] for both source and extracted builds.
    const launchers = [
      [process.execPath, process.argv[1]],
      ['node', process.argv[1]],
    ];
    const root = join(homedir(), '.emdash/workspace-server/');
    // The bundled node resolves symlinks (including HOME); argv[1] may still name "current".
    const installed = /^([^\0]+?\/)(versions\/\d+\.\d+\.\d+[\w.+-]*|current)\/node/.exec(text);
    if (
      installed &&
      (installed[1] === root || (existsSync(root) && installed[1] === `${realpathSync(root)}/`))
    ) {
      for (const scriptRoot of [root, installed[1]]) {
        for (const dir of [installed[2], 'current']) {
          launchers.push([installed[0], `${scriptRoot}${dir}/dist/index.mjs`]);
        }
      }
    }
    for (const launcher of launchers) {
      const program = launcher.join(separator);
      if (text === program) throw new Error('Socket path is implicit');
      const prefix = program + separator;
      if (!text.startsWith(prefix)) continue;
      const args = text.slice(prefix.length);
      if (args === 'serve') throw new Error('Socket path is implicit');
      // ps flattens argv. Match complete known prefixes; splitting on spaces breaks paths.
      const match = new RegExp(
        `^(?:serve${separator})?--socket(?:-path)?(?:[=${separator}]([^\\0]+))?$`,
        's'
      ).exec(args);
      if (!match) return ok(false);
      let path = match[1];
      if (!path) throw new Error('Socket path is implicit');
      if (!isAbsolute(path)) {
        if (!command.cwd) throw new Error('Unknown daemon cwd');
        path = `${command.cwd()}/${path}`;
      }
      if (path === socketPath) return ok(true);
      // The socket itself may have been unlinked. Compare its directories, not its inode.
      if (basename(path) !== basename(socketPath)) return ok(false);
      try {
        return ok(realpathSync(dirname(path)) === realpathSync(dirname(socketPath)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ok(false);
        throw error;
      }
    }
    return ok(false);
  } catch (error) {
    return err({
      type: 'identity',
      message: `Cannot verify workspace daemon pid ${pid}; check the process before continuing: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}
