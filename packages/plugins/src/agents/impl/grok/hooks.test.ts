import { Buffer } from 'node:buffer';
import { exec, execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withDecodedHookScripts } from '../../testing/decode-hook-text';
import { createMemoryFs } from '../../testing/memory-fs';
import { GROK_HOOKS_PATH, buildGrokHookConfig } from './hooks';

/** The command Emdash installs for Grok's SessionStart hook. */
async function sessionStartCommand(): Promise<string> {
  const fs = createMemoryFs();
  await buildGrokHookConfig().writeHooks(fs, []);
  const config = JSON.parse(fs.files.get(GROK_HOOKS_PATH) ?? '{}') as {
    hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
  };
  const command = config.hooks.SessionStart[0]?.hooks[0]?.command;
  if (!command) throw new Error('Grok SessionStart hook was not installed');
  return command;
}

/** Runs `run` against a hook server that records request bodies, and never answers if `hang`. */
async function withHookServer(
  run: (env: Record<string, string>, bodies: string[]) => Promise<void>,
  { hang = false } = {}
): Promise<void> {
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString());
      if (!hang) response.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const env = {
      EMDASH_HOOK_PORT: String((server.address() as AddressInfo).port),
      EMDASH_HOOK_NONCE: 'nonce',
      EMDASH_PTY_ID: 'pty-1',
    };
    await run(env, bodies);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

afterEach(() => vi.restoreAllMocks());

describe('Grok hook config', () => {
  it.skipIf(process.platform === 'win32')(
    'does not invoke its custom session hook outside Emdash',
    async () => {
      const command = await sessionStartCommand();

      const shellCommand = `curl() { printf called; }; ${command}`;
      const outsideEmdash = spawnSync('/bin/sh', ['-c', shellCommand], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '' },
      });
      const insideEmdash = spawnSync('/bin/sh', ['-c', shellCommand], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          EMDASH_HOOK_PORT: '1234',
          EMDASH_HOOK_NONCE: 'nonce',
          EMDASH_PTY_ID: 'pty-1',
          GROK_SESSION_ID: 'session-1',
        },
      });

      expect(outsideEmdash.status).toBe(0);
      expect(outsideEmdash.stdout).toBe('');
      expect(insideEmdash.status).toBe(0);
      expect(insideEmdash.stdout).toBe('called');
    }
  );

  it.skipIf(process.platform === 'win32')(
    'gives up on a hook server that never responds to its session hook',
    async () => {
      const command = await sessionStartCommand();
      await withHookServer(
        async (hookEnv, bodies) => {
          const error = await new Promise((resolve) => {
            execFile(
              '/bin/sh',
              ['-c', command],
              {
                env: { PATH: process.env.PATH ?? '', ...hookEnv, GROK_SESSION_ID: 'session-1' },
                // Ends a hook that has no timeout of its own, as an error.
                timeout: 8000,
              },
              resolve
            );
          });
          expect(error).toBeNull();
          expect(bodies).toEqual(['{"session_id":"session-1"}']);
        },
        { hang: true }
      );
    },
    15_000
  );

  it.skipIf(process.platform === 'win32')(
    'posts any session id as valid JSON',
    async () => {
      const command = await sessionStartCommand();
      await withHookServer(async (hookEnv, bodies) => {
        // Every control character an environment variable can hold: all but NUL.
        const controls = Array.from({ length: 0x1f }, (_, i) => String.fromCharCode(i + 1));
        const ids = [
          'session-1',
          'café-日本語-🚀',
          'a"b\\c\\"d$(e)`f`%s&\'g',
          '\\n\\u0041',
          ...controls.map((control) => `a${control}b`),
          controls.join(''),
          '\n\nleading, embedded\n\nand trailing\n\n',
          '\n',
          '',
        ];
        for (const id of [...ids, undefined]) {
          const env = { PATH: process.env.PATH ?? '', ...hookEnv, GROK_SESSION_ID: id };
          const result = await new Promise((resolve) => {
            execFile('/bin/sh', ['-c', command], { env }, (error, stdout, stderr) =>
              resolve({ error, stdout, stderr })
            );
          });
          expect(result).toEqual({ error: null, stdout: '', stderr: '' });
        }
        expect(bodies.map((body) => JSON.parse(body))).toEqual(
          [...ids, ''].map((id) => ({ session_id: id }))
        );
      });
    },
    15_000
  );

  it('posts its session id with a bounded request on Windows', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const script = withDecodedHookScripts(await sessionStartCommand());

    expect(script).toContain('[string]$env:GROK_SESSION_ID');
    // A cmdlet's module load writes progress records to stderr.
    expect(script).not.toMatch(/ConvertTo-Json|New-Object/);
    expect(script).toContain("$request.Headers.Add('X-Emdash-Event-Type', 'session')");
    expect(script).toContain('$request.Timeout = 2000; ');
  });
});

describe.runIf(process.platform === 'win32')('Grok session hook with Windows PowerShell', () => {
  /** Runs the hook through cmd.exe, returning its output bytes. */
  async function runSessionHook(env: Record<string, string | undefined>) {
    const command = await sessionStartCommand();
    return await new Promise<{ status: number | null; stdout: Buffer; stderr: Buffer }>(
      (resolve) => {
        exec(
          command,
          { env: { ...process.env, ...env }, encoding: 'buffer', timeout: 30_000 },
          (error, stdout, stderr) =>
            resolve({ status: error ? (error.code ?? null) : 0, stdout, stderr })
        );
      }
    );
  }
  const silent = { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };

  it.each([
    ['ASCII', 'session-1', '{"session_id":"session-1"}'],
    ['UTF-8', 'café-日本語-🚀', '{"session_id":"café-日本語-🚀"}'],
    ['JSON syntax', 'a"b\\c\td', '{"session_id":"a\\u0022b\\u005cc\\u0009d"}'],
    ['unset', undefined, '{"session_id":""}'],
  ])(
    'silently posts a session id: %s',
    async (_name, id, body) => {
      await withHookServer(async (hookEnv, bodies) => {
        expect(await runSessionHook({ ...hookEnv, GROK_SESSION_ID: id })).toEqual(silent);
        expect(bodies).toEqual([body]);
        expect(JSON.parse(body)).toEqual({ session_id: id ?? '' });
      });
    },
    60_000
  );

  it('gives up on a hook server that never responds', async () => {
    await withHookServer(
      async (hookEnv, bodies) => {
        const start = performance.now();
        expect(await runSessionHook({ ...hookEnv, GROK_SESSION_ID: 'session-1' })).toEqual(silent);
        // It did wait for the response; an unbounded wait would hit the process timeout.
        expect(performance.now() - start).toBeGreaterThan(1_900);
        expect(bodies).toEqual(['{"session_id":"session-1"}']);
      },
      { hang: true }
    );
  }, 60_000);
});
