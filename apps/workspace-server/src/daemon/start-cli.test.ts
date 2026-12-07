import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactAll } from '@emdash/shared/logger';
import { expect, it } from 'vitest';

// The real CLI's stderr is matched line by line in the desktop's
// src/core/services/hosts/node/workspace-server/provision/daemon-control.ts.
it.skipIf(process.platform === 'win32').each(['healthy', 'slow', 'dead'])(
  'start CLI: %s child',
  async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), 'ws-cli-'));
    const entrypoint = join(dir, 'cli.mjs');
    const socket = join(dir, 'home', 'alice', 'ws.sock');
    const source = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
    await writeFile(
      entrypoint,
      `
    import { writeFileSync } from 'node:fs';
    const [, , action, , socketPath] = process.argv;
    if (action === 'start') {
      await import(${source('../index.ts')});
    } else if (action === 'serve') {
      if (process.env.CHILD_MODE === 'dead') {
        writeFileSync(2, 'private child diagnostic\\n');
        process.exit(42);
      }
      writeFileSync(socketPath + '.test-pid', String(process.pid));
      setTimeout(() => process.exit(), 15000);
      if (process.env.CHILD_MODE === 'healthy') {
        const { serveSocket } = await import(${source('../wire/serve-socket.ts')});
        const { createTestWorkspaceWireController } = await import(${source('../testing/controller.ts')});
        await serveSocket(createTestWorkspaceWireController(), { socketPath });
      }
    }
  `
    );
    try {
      const result = spawnSync(process.execPath, [entrypoint, 'start', '--socket', socket], {
        env: { ...process.env, CHILD_MODE: mode, NODE_OPTIONS: '--import tsx' },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(result.status, result.stderr).toBe(mode === 'healthy' ? 0 : 1);
      if (mode === 'slow')
        expect(result.stderr).toBe(
          redactAll(`workspace-server failed: connect ENOENT ${socket}\n`)
        );
      if (mode === 'dead') {
        expect(result.stderr).toBe(
          redactAll(
            `workspace-server failed: serve child exited with code 42\nServer log: ${socket}.log\n`
          )
        );
        expect(await readFile(`${socket}.log`, 'utf8')).toContain('private child diagnostic');
      }
    } finally {
      const pid = await readFile(`${socket}.test-pid`, 'utf8').catch(() => undefined);
      if (pid) process.kill(Number(pid));
      await rm(dir, { recursive: true, force: true });
    }
  },
  20_000
);
