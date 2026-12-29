import { execFile, spawnSync } from 'node:child_process';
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
      const bodies: string[] = [];
      const server = createServer((request) => {
        let body = '';
        request.on('data', (chunk: Buffer) => (body += chunk.toString()));
        request.on('end', () => bodies.push(body));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const error = await new Promise((resolve) => {
          execFile(
            '/bin/sh',
            ['-c', command],
            {
              env: {
                PATH: process.env.PATH ?? '',
                EMDASH_HOOK_PORT: String((server.address() as AddressInfo).port),
                EMDASH_HOOK_NONCE: 'nonce',
                EMDASH_PTY_ID: 'pty-1',
                GROK_SESSION_ID: 'session-1',
              },
              // Ends a hook that has no timeout of its own, as an error.
              timeout: 8000,
            },
            resolve
          );
        });
        expect(error).toBeNull();
        expect(bodies).toEqual(['{"session_id":"session-1"}']);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
    15_000
  );

  it('posts its session id with a bounded request on Windows', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const script = withDecodedHookScripts(await sessionStartCommand());

    expect(script).toContain(
      '$payload = @{ session_id = $env:GROK_SESSION_ID } | ConvertTo-Json -Compress; '
    );
    expect(script).toContain("$request.Headers.Add('X-Emdash-Event-Type', 'session')");
    expect(script).toContain('$request.Timeout = 2000; ');
  });
});
