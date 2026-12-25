import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { ok, type Result } from '@emdash/shared';
import { recordSpawn } from '@emdash/shared/perf';
import { createChildProcessTreeTerminator } from '#primitives/exec/node';
import { SHELL_ENV_CAPTURE_GUARD, type ShellEnvCapture, type ShellEnvCaptureError } from './types';

export type CaptureShellEnvOptions = {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly now?: () => number;
};

export function parseEnvOutput(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    if (key && /^[A-Za-z_]\w*$/.test(key)) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * A value can contain newlines (a PEM key, JSON, an exported bash function), so entries are read
 * NUL-separated, or line by line where `env` has no `-0`. The marker cuts off anything the shell's
 * startup files printed.
 */
const MARKER = '__EMDASH_SHELL_ENV__';
const CAPTURE_COMMAND = `printf '\\0${MARKER}\\0'; env -0 || env`;

function parseCaptureOutput(raw: string): Record<string, string> {
  const output = raw.split(`\0${MARKER}\0`).pop() ?? raw;
  if (!output.includes('\0')) return parseEnvOutput(output);

  const result: Record<string, string> = {};
  for (const entry of output.split('\0')) {
    const eq = entry.indexOf('=');
    const key = entry.slice(0, Math.max(eq, 0));
    if (/^[A-Za-z_]\w*$/.test(key)) result[key] = entry.slice(eq + 1);
  }
  return result;
}

export async function captureShellEnv(
  options: CaptureShellEnvOptions = {}
): Promise<Result<ShellEnvCapture, ShellEnvCaptureError>> {
  const baseEnv = options.baseEnv ?? process.env;
  const now = options.now ?? Date.now;

  if (process.platform === 'win32') {
    return ok({
      env: withoutCaptureGuard(stringEnv(baseEnv)),
      source: 'windows',
      capturedAt: now(),
    });
  }

  const shell = resolveLoginShell(baseEnv);
  const timeoutMs = options.timeoutMs ?? 5_000;
  const shellEnvProbeOptions = {
    env: {
      ...baseEnv,
      ...SHELL_ENV_CAPTURE_GUARD,
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
  };
  recordSpawn('shell', shell);
  const child = spawn(shell, ['-ilc', CAPTURE_COMMAND], shellEnvProbeOptions);
  const terminator = createChildProcessTreeTerminator(child, {
    platform: process.platform,
    processGroup: true,
  });

  return await new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let failureMessage: string | undefined;
    let settled = false;
    const finish = (result: Result<ShellEnvCapture, ShellEnvCaptureError>): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timeout = setTimeout(() => {
      failureMessage = `Timed out after ${timeoutMs}ms`;
      finish({ success: false, error: { type: 'capture-failed', shell, message: failureMessage } });
      const shellExited =
        (child.exitCode !== null && child.exitCode !== undefined) ||
        (child.signalCode !== null && child.signalCode !== undefined);
      const stdoutOpen = child.stdout !== null && !child.stdout.readableEnded;
      const stderrOpen = child.stderr !== null && !child.stderr.readableEnded;
      if (!shellExited || stdoutOpen || stderrOpen) {
        // A descendant that calls setsid(2) can still escape this process group.
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The process group can disappear between the timeout and the signal.
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled || failureMessage) return;
      stdout += chunk;
      if (Buffer.byteLength(stdout) > 1024 * 1024) {
        failureMessage = 'shell env capture exceeded the 1 MB stdout limit';
        void terminator.terminate('SIGKILL');
      }
    });
    child.stderr?.on('data', (chunk: string) => {
      if (Buffer.byteLength(stderr) <= 1024 * 1024) stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timeout);
      finish({ success: false, error: { type: 'capture-failed', shell, message: error.message } });
    });
    child.on('close', (status, signal) => {
      clearTimeout(timeout);
      if (failureMessage) {
        finish({
          success: false,
          error: { type: 'capture-failed', shell, message: failureMessage },
        });
        return;
      }
      if (signal) {
        finish({
          success: false,
          error: { type: 'capture-failed', shell, message: `killed by ${signal}` },
        });
        return;
      }
      if (status !== 0) {
        finish({
          success: false,
          error: {
            type: 'capture-failed',
            shell,
            message: stderr.trim() || `shell env capture exited with status ${status}`,
          },
        });
        return;
      }
      finish(
        ok({
          env: withoutCaptureGuard(parseCaptureOutput(stdout)),
          source: 'login-shell',
          capturedAt: now(),
        })
      );
    });
  });
}

function withoutCaptureGuard(env: Record<string, string>): Record<string, string> {
  for (const key of Object.keys(SHELL_ENV_CAPTURE_GUARD)) {
    delete env[key];
  }
  return env;
}

export function resolveLoginShell(env: NodeJS.ProcessEnv = process.env): string {
  return candidateShells(env).find((candidate) => existsSync(candidate)) ?? '/bin/sh';
}

function candidateShells(env: NodeJS.ProcessEnv): string[] {
  const candidates = [env.SHELL, userShell(), '/bin/bash', '/bin/sh'].filter(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0
  );
  return [...new Set(candidates)];
}

function userShell(): string | undefined {
  try {
    return os.userInfo().shell ?? undefined;
  } catch {
    return undefined;
  }
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}
