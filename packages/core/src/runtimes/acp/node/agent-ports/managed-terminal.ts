import { StringDecoder } from 'node:string_decoder';
import type { TerminalState } from '#runtimes/acp/api';
import type { AcpTerminalExit, AcpTerminalProcess } from '#runtimes/acp/api/transport';

/** Default per-terminal output byte cap (4 MB). */
const DEFAULT_OUTPUT_BYTE_LIMIT = 4 * 1024 * 1024;

/**
 * Owns the lifecycle of a single ACP-requested terminal command.
 * Buffers stdout+stderr output up to an optional byte limit (ring-buffer:
 * oldest bytes are discarded first, `truncated` is set to true).
 * Output chunks are decoded incrementally with StringDecoder so multibyte
 * UTF-8 sequences are never split across chunk boundaries.
 */
export class ManagedAgentTerminal {
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private readonly chunks: string[] = [];
  private bytes = 0;
  private _truncated = false;
  private _exitStatus: AcpTerminalExit | null = null;
  private readonly waiters: ((s: AcpTerminalExit) => void)[] = [];
  private readonly byteLimit: number;
  private readonly proc: AcpTerminalProcess;

  readonly terminalId: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;

  constructor(
    terminalId: string,
    command: string,
    args: string[],
    cwd: string,
    proc: AcpTerminalProcess,
    private readonly onOutput: (chunk: string, truncated: boolean) => void,
    private readonly onExitCb: (status: AcpTerminalExit) => void,
    byteLimit?: number | null
  ) {
    this.terminalId = terminalId;
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.proc = proc;
    this.byteLimit = byteLimit ?? DEFAULT_OUTPUT_BYTE_LIMIT;
  }

  /** Subscribe only after the manager has registered and published this terminal. */
  observe(): void {
    const proc = this.proc;
    proc.stdout.on('data', (d: Buffer) => this.append(this.stdoutDecoder.write(d)));
    proc.stderr?.on('data', (d: Buffer) => this.append(this.stderrDecoder.write(d)));

    proc.onError((error) => {
      if (this._exitStatus) return;
      this.append(`Terminal process failed: ${error.message}\n`);
      this.finish({ exitCode: 1, signal: null });
    });
    proc.onExit((status) => this.finish(status));
  }

  private finish(status: AcpTerminalExit): void {
    if (this._exitStatus) return;
    this.append(this.stdoutDecoder.end());
    this.append(this.stderrDecoder.end());
    this._exitStatus = status;
    if (this.fallbackTimer) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
    this.waiters.splice(0).forEach((w) => w(status));
    this.onExitCb(status);
  }

  private append(text: string): void {
    if (!text) return;

    const incoming = Buffer.byteLength(text, 'utf8');
    let retained = text;
    if (incoming > this.byteLimit) {
      this._truncated = true;
      this.chunks.length = 0;
      this.bytes = 0;
      retained = truncateUtf8(text, this.byteLimit);
    } else {
      this.bytes += incoming;
      if (this.bytes > this.byteLimit) {
        // Discard oldest chunks until we're under the limit.
        this._truncated = true;
        while (this.chunks.length > 0 && this.bytes > this.byteLimit) {
          const oldest = this.chunks.shift()!;
          this.bytes -= Buffer.byteLength(oldest, 'utf8');
        }
      }
    }

    if (retained) {
      this.chunks.push(retained);
      if (incoming > this.byteLimit) this.bytes = Buffer.byteLength(retained, 'utf8');
    }
    this.onOutput(text, this._truncated);
  }

  /** Lifecycle metadata only — no output text (see terminalStateSchema). */
  snapshot(): TerminalState {
    return {
      terminalId: this.terminalId,
      command: this.command,
      args: this.args,
      cwd: this.cwd,
      truncated: this._truncated,
      exitStatus: this._exitStatus,
    };
  }

  /**
   * The agent-facing ACP `terminal/output` surface: joins the ring buffer on
   * demand. Not used on the client publish path.
   */
  outputSnapshot(): { output: string; truncated: boolean; exitStatus: AcpTerminalExit | null } {
    return {
      output: this.chunks.join(''),
      truncated: this._truncated,
      exitStatus: this._exitStatus,
    };
  }

  waitForExit(): Promise<AcpTerminalExit> {
    if (this._exitStatus) return Promise.resolve(this._exitStatus);
    return new Promise<AcpTerminalExit>((resolve) => this.waiters.push(resolve));
  }

  async kill(): Promise<void> {
    try {
      await this.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  private fallbackTimer: ReturnType<typeof setTimeout> | undefined;

  dispose(): Promise<void> {
    const termination = this.kill();
    this.chunks.length = 0;
    this.bytes = 0;
    if (!this._exitStatus && !this.fallbackTimer) {
      this.fallbackTimer = setTimeout(() => {
        this.fallbackTimer = undefined;
        this.finish({ exitCode: null, signal: 'SIGTERM' });
      }, 100);
    }
    return termination;
  }
}

function truncateUtf8(text: string, byteLimit: number): string {
  if (byteLimit <= 0) return '';
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= byteLimit) return text;
  let start = bytes.length - byteLimit;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString('utf8');
}
