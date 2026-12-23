import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureShellEnv } from './capture';

// Runs a real login shell; `capture.test.ts` covers the options and errors with a mocked spawn.
describe.skipIf(process.platform === 'win32')('captureShellEnv with a real shell', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'emdash-shell-env-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('keeps values that contain newlines and ignores startup output', async () => {
    const key = '-----BEGIN KEY-----\nMIIB\nQUJD==\n-----END KEY-----';
    await writeFile(path.join(home, '.profile'), 'echo "TIP=printed at startup"\n');

    const result = await captureShellEnv({
      baseEnv: { HOME: home, PATH: process.env.PATH, SHELL: '/bin/sh', DEPLOY_KEY: key },
    });

    expect(result.success && result.data.env).toMatchObject({ HOME: home, DEPLOY_KEY: key });
    expect(result.success && Object.keys(result.data.env)).not.toContain('QUJD');
    expect(result.success && Object.keys(result.data.env)).not.toContain('TIP');
  });
});
