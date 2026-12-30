import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loopbackCurlCommand } from './loopback-curl';

const nonce = 'loopback-nonce';
const shells = [
  '/bin/sh',
  '/bin/bash',
  '/bin/dash',
  '/bin/zsh',
  '/bin/mksh',
  // On Linux, the only one whose pipelines are sockets.
  '/bin/ksh',
].filter((shell) => existsSync(shell));

type Upload = { token: string | string[] | undefined; body: Buffer };

/** A loopback server that records each request's token and exact body bytes. */
async function withUploadServer(
  run: (port: number, uploads: Upload[]) => Promise<void>
): Promise<void> {
  const uploads: Upload[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      uploads.push({ token: request.headers['x-emdash-token'], body: Buffer.concat(chunks) });
      response.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run((server.address() as AddressInfo).port, uploads);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function runShell(
  shell: string,
  script: string,
  input: Buffer,
  env: Record<string, string> = {}
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(shell, ['-c', script], {
    env: { PATH: process.env.PATH ?? '', NONCE: nonce, ...env },
    timeout: 10_000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  // A shell that never reads stdin can exit before this write, which then fails with EPIPE, even
  // for an empty input. Input that a shell should have read still fails the callers' assertions.
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
  child.stdin.end(input);
  const [status] = (await once(child, 'close')) as [number | null];
  return { status, stdout, stderr };
}

/** Puts external `printf` and `print` programs that record their argv first on PATH. */
async function withArgvSpies(
  run: (path: string, recorded: () => string) => Promise<void>
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'loopback-curl-'));
  const log = join(dir, 'argv.log');
  try {
    writeFileSync(log, '');
    for (const program of ['printf', 'print']) {
      const spy = join(dir, program);
      writeFileSync(
        spy,
        `#!/bin/sh\necho "${program} $*" >> "${log}"\nexec /usr/bin/printf "$@"\n`
      );
      chmodSync(spy, 0o755);
    }
    await run(`${dir}:${process.env.PATH ?? ''}`, () => readFileSync(log, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('loopbackCurlCommand', () => {
  it('contains no single quotes and passes -q to curl first', () => {
    for (const platform of ['posix', 'windows'] as const) {
      const command = loopbackCurlCommand('NONCE', '-s "http://127.0.0.1:1/"', platform);
      expect(command).not.toContain("'");
      expect(command.match(/\bcurl .*?--noproxy/g)).toEqual(['curl -q --noproxy']);
    }
  });

  it.skipIf(process.platform === 'win32').each(shells)(
    'authenticates and forwards stdin byte for byte (%s)',
    async (shell) => {
      const everyByte = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
      const bodies = [
        everyByte,
        Buffer.alloc(0),
        Buffer.from('{"text":"h\u00e9llo \u2713"}\n\nlast\n'),
        // Larger than a pipe's buffer.
        Buffer.concat(Array.from({ length: 1024 }, () => everyByte)),
      ];
      await withUploadServer(async (port, uploads) => {
        const command = loopbackCurlCommand(
          'NONCE',
          `-sS -f -H "Expect:" --data-binary @- "http://127.0.0.1:${port}/"`,
          'posix'
        );
        for (const body of bodies) {
          expect(await runShell(shell, command, body)).toEqual({
            status: 0,
            stdout: '',
            stderr: '',
          });
        }
        expect(uploads.map((upload) => upload.token)).toEqual(bodies.map(() => nonce));
        expect(uploads.every((upload, index) => upload.body.equals(bodies[index]))).toBe(true);
      });
    }
  );

  it.skipIf(process.platform === 'win32').each(shells)(
    "leaves the calling shell's stdin alone (%s)",
    async (shell) => {
      // Reads one line of the caller's stdin, as curl would read a body.
      const stub = 'curl() { read -r line; echo "curl:$line"; }';
      const command = loopbackCurlCommand('NONCE', '', 'posix');
      for (const call of [command, `( ${command} )`, `( ( ${command} ) || true )`]) {
        const result = await runShell(
          shell,
          `${stub}; ${call}; read -r line; echo "caller:$line"`,
          Buffer.from('first\nsecond\n')
        );
        expect(result).toEqual({ status: 0, stdout: 'curl:first\ncaller:second\n', stderr: '' });
      }
    }
  );

  // mksh has no printf builtin. Shells also inherit each other's version variables.
  it.skipIf(process.platform === 'win32').each(shells)(
    'never passes the nonce to an external program (%s)',
    async (shell) => {
      await withUploadServer(async (port, uploads) => {
        await withArgvSpies(async (path, recorded) => {
          const command = loopbackCurlCommand('NONCE', `-sS "http://127.0.0.1:${port}/"`, 'posix');
          const wrapped = 'printf() { env printf "$@"; }; ';
          for (const [script, env] of [
            [command, {}],
            [command, { KSH_VERSION: 'fake', ZSH_VERSION: 'fake' }],
            [wrapped + command, {}],
            [`set -e; ${command}`, {}],
          ] as const) {
            expect(await runShell(shell, script, Buffer.alloc(0), { PATH: path, ...env })).toEqual({
              status: 0,
              stdout: '',
              stderr: '',
            });
          }
          expect(uploads.map((upload) => upload.token)).toEqual([nonce, nonce, nonce, nonce]);
          expect(recorded()).toBe('');
        });
      });
    }
  );

  it.skipIf(process.platform === 'win32').each(shells)(
    'writes the nonce into the curl config literally (%s)',
    async (shell) => {
      const script = `curl() { cat /dev/fd/3; }; ${loopbackCurlCommand('NONCE', '', 'posix')}`;
      for (const literal of ['-n', '-e', '%s %d', 'a\\nb\\\\c', '$HOME `id` *']) {
        expect(await runShell(shell, script, Buffer.alloc(0), { NONCE: literal })).toEqual({
          status: 0,
          stdout: `header = "X-Emdash-Token: ${literal}"\n`,
          stderr: '',
        });
      }
    }
  );

  // Covers the fallback on machines without mksh.
  it.skipIf(process.platform === 'win32' || !existsSync('/bin/bash')).each([
    {
      builtins: 'only print',
      // Read-only, so that the command cannot unset this stand-in for a builtin.
      setup: 'enable -n printf; print() { [ "$1 $2" = "-r --" ] && echo "$3"; }; readonly -f print',
      token: nonce,
    },
    { builtins: 'neither printf nor print', setup: 'enable -n printf', token: undefined },
  ])('keeps the nonce off argv when the shell has $builtins', async ({ setup, token }) => {
    await withUploadServer(async (port, uploads) => {
      await withArgvSpies(async (path, recorded) => {
        const command = loopbackCurlCommand('NONCE', `-sS "http://127.0.0.1:${port}/"`, 'posix');
        await runShell('/bin/bash', `${setup}; ${command}`, Buffer.alloc(0), { PATH: path });
        expect(uploads.map((upload) => upload.token)).toEqual([token]);
        expect(recorded()).toBe('');
      });
    });
  });
});
