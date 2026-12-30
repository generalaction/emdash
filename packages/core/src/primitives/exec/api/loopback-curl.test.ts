import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  input: Buffer
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(shell, ['-c', script], {
    env: { PATH: process.env.PATH ?? '', NONCE: nonce },
    timeout: 10_000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdin.end(input);
  const [status] = (await once(child, 'close')) as [number | null];
  return { status, stdout, stderr };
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
});
