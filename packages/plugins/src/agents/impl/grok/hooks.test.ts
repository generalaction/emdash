import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { createMemoryFs } from '../../testing/memory-fs';
import { GROK_HOOKS_PATH, buildGrokHookConfig } from './hooks';

describe('Grok hook config', () => {
  it.skipIf(process.platform === 'win32')(
    'does not invoke its custom session hook outside Emdash',
    async () => {
      const fs = createMemoryFs();
      await buildGrokHookConfig().writeHooks(fs, []);
      const config = JSON.parse(fs.files.get(GROK_HOOKS_PATH) ?? '{}') as {
        hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
      };
      const command = config.hooks.SessionStart[0]?.hooks[0]?.command;
      expect(command).toBeDefined();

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
});
