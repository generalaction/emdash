import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureShellEnv } from './capture';

const envSupportsNul = spawnSync('env', ['-0'], { stdio: 'ignore' }).status === 0;
const KEY = '-----BEGIN KEY-----\nMIIB\nQUJD==\n-----END KEY-----';

// Runs a real login shell; `capture.test.ts` covers the options and errors with a mocked spawn.
describe.skipIf(process.platform === 'win32')('captureShellEnv with a real shell', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'emdash-shell-env-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function capture(profile: string): Promise<Record<string, string>> {
    await writeFile(path.join(home, '.profile'), `echo "TIP=printed at startup"\n${profile}`);
    const result = await captureShellEnv({
      baseEnv: { HOME: home, PATH: process.env.PATH, SHELL: '/bin/sh', DEPLOY_KEY: KEY, ONE: '1' },
    });
    if (!result.success) throw new Error('capture failed');
    return result.data.env;
  }

  it('reads variables and ignores startup output', async () => {
    const env = await capture('');

    expect(env).toMatchObject({ HOME: home, ONE: '1' });
    expect(env).not.toHaveProperty('TIP');
  });

  it('does not block the event loop while the shell starts', async () => {
    const started = captureShellEnv({
      baseEnv: { HOME: home, PATH: process.env.PATH, SHELL: '/bin/sh' },
    });
    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
    }, 0);
    await started;
    expect(timerFired).toBe(true);
  });

  it.skipIf(!envSupportsNul)('keeps values that contain newlines', async () => {
    const env = await capture('');

    expect(env.DEPLOY_KEY).toBe(KEY);
    expect(env).not.toHaveProperty('QUJD');
  });

  it('falls back to lines when env has no -0', async () => {
    const bin = path.join(home, 'bin');
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'env'),
      '#!/bin/sh\n[ "$1" = -0 ] && exit 1\nexec /usr/bin/env "$@"\n',
      { mode: 0o755 }
    );
    const env = await capture(`PATH="${bin}:$PATH"\n`);

    expect(env).toMatchObject({ HOME: home, ONE: '1', DEPLOY_KEY: '-----BEGIN KEY-----' });
    expect(env).not.toHaveProperty('TIP');
  });

  it('settles on timeout when a startup process keeps stdout open', async () => {
    await writeFile(path.join(home, '.profile'), 'sleep 12 &\n');
    const started = Date.now();
    const result = await captureShellEnv({
      baseEnv: { HOME: home, PATH: process.env.PATH, SHELL: '/bin/sh' },
      timeoutMs: 1000,
    });

    expect(result).toEqual({
      success: false,
      error: {
        type: 'capture-failed',
        shell: '/bin/sh',
        message: 'Timed out after 1000ms',
      },
    });
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
