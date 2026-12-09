import { recordSpawn } from '@emdash/shared/perf';
import * as nodePty from 'node-pty';
import { ProcessTreeTerminator, type TaskkillRunner } from '#primitives/exec/node';
import {
  normalizeSignal,
  PosixPtyTerminator,
  type PtyExitInfo,
  type PtyProcess,
  type PtySpawner,
  type PtySpawnSpec,
} from '#services/pty/api';

const MIN_COLS = 2;
const MIN_ROWS = 1;

type NodePtyLike = {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(handler: (data: string) => void): void;
  onExit(
    handler: (event: { exitCode: number | null; signal?: number | string | null }) => void
  ): void;
  on?: (event: 'error', handler: (error: NodeJS.ErrnoException) => void) => void;
  once?: (event: 'ready_datapipe' | 'exit', handler: () => void) => void;
  removeListener?: (event: 'ready_datapipe', handler: () => void) => void;
};

export class NodePtySpawner implements PtySpawner {
  constructor(
    private readonly options: {
      platform?: NodeJS.Platform;
      taskkill?: TaskkillRunner;
    } = {}
  ) {}

  async spawn(spec: PtySpawnSpec): Promise<PtyProcess> {
    try {
      const { invocation } = spec;
      recordSpawn('pty', invocation.executable);
      const args = invocation.kind === 'argv' ? [...invocation.argv] : invocation.rawArguments;
      const proc = nodePty.spawn(invocation.executable, args, {
        name: 'xterm-256color',
        cols: spec.cols,
        rows: spec.rows,
        cwd: spec.cwd,
        env: spec.env,
      });
      suppressExpectedNodePtyErrors(proc);
      return new NodePtyProcess(
        proc,
        new PosixPtyTerminator(),
        this.options.platform ?? process.platform,
        this.options.taskkill
      );
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      throw new Error(`Failed to spawn PTY: ${message}`);
    }
  }
}

class NodePtyProcess implements PtyProcess {
  private killed = false;
  private exited = false;
  private readonly windowsTerminator: ProcessTreeTerminator;

  constructor(
    private readonly proc: NodePtyLike,
    private readonly posixTerminator: Pick<
      PosixPtyTerminator,
      'kill' | 'markExited'
    > = new PosixPtyTerminator(),
    private readonly platform: NodeJS.Platform = process.platform,
    taskkill?: TaskkillRunner
  ) {
    this.windowsTerminator = new ProcessTreeTerminator(
      {
        get pid() {
          return proc.pid;
        },
        isExited: () => this.exited,
        kill: () => this.killPty(),
      },
      { platform: 'win32', taskkill }
    );
  }

  write(data: string): void {
    this.proc.write(data);
  }

  resize(cols: number, rows: number): void {
    const c = Number.isFinite(cols) ? Math.max(MIN_COLS, Math.floor(cols)) : MIN_COLS;
    const r = Number.isFinite(rows) ? Math.max(MIN_ROWS, Math.floor(rows)) : MIN_ROWS;
    try {
      this.proc.resize(c, r);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      if (/EBADF|ENOTTY|ioctl\(2\) failed|not open|Napi::Error/.test(message)) return;
      process.stderr.write(`NodePtyProcess: resize failed: ${message}\n`);
    }
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;

    const pid = this.proc.pid;
    if (this.platform === 'win32' && pid === 0 && this.proc.once) {
      if (this.exited) return;
      // node-pty publishes the PID on ready_datapipe, but defers its own kill until
      // the first output byte. A silent child may never produce one.
      const terminate = () => void this.windowsTerminator.terminate();
      this.proc.once('ready_datapipe', terminate);
      this.proc.once('exit', () => {
        this.exited = true;
        this.proc.removeListener?.('ready_datapipe', terminate);
      });
      return;
    }
    if (!Number.isInteger(pid) || pid <= 0) {
      this.killPty();
      return;
    }
    if (this.platform === 'win32') {
      void this.windowsTerminator.terminate();
      return;
    }

    this.posixTerminator.kill(pid, () => this.killPty());
  }

  onData(handler: (data: string) => void): void {
    this.proc.onData(handler);
  }

  onExit(handler: (info: PtyExitInfo) => void): void {
    this.proc.onExit(({ exitCode, signal }) => {
      this.exited = true;
      this.posixTerminator.markExited();
      handler({ exitCode, signal: normalizeSignal(signal) ?? null });
    });
  }

  getPid(): number {
    return this.proc.pid;
  }

  private killPty(): void {
    try {
      this.proc.kill();
    } catch {}
  }
}

function suppressExpectedNodePtyErrors(
  proc: NodePtyLike,
  platform: NodeJS.Platform = process.platform
): void {
  if (platform !== 'win32') return;
  proc.on?.('error', (error) => {
    if (error.code === 'EPIPE' || error.code === 'EIO') return;
    process.stderr.write(`node-pty: unexpected PTY error: ${error.message}\n`);
  });
}
