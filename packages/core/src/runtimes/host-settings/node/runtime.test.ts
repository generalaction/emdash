import * as fs from 'node:fs/promises';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostSettingsRuntime } from './runtime';

describe('HostSettingsRuntime', () => {
  let directory: string | undefined;
  let runtime: HostSettingsRuntime | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    runtime?.dispose();
    runtime = undefined;
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'get returns io-failed when the settings file is unreadable',
    async () => {
      directory = await mkdtemp(path.join(os.tmpdir(), 'host-settings-'));
      const settingsPath = path.join(directory, 'settings.json');
      await writeFile(settingsPath, '{}');
      await chmod(settingsPath, 0o000);
      runtime = new HostSettingsRuntime({ settingsPath });

      try {
        await expect(runtime.get()).resolves.toMatchObject({
          success: false,
          error: { type: 'io-failed' },
        });
      } finally {
        await chmod(settingsPath, 0o600);
      }
    }
  );

  it('update returns the written settings while an older read is in flight', async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'host-settings-'));
    const settingsPath = path.join(directory, 'settings.json');
    await writeFile(settingsPath, '{}');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(fs, 'readFile').mockImplementationOnce(async () => {
      await gate;
      return '{}';
    });
    runtime = new HostSettingsRuntime({ settingsPath });

    const update = runtime.update({ shellSetup: 'echo updated' });
    release();

    await expect(update).resolves.toMatchObject({
      success: true,
      data: { settings: { shellSetup: 'echo updated' } },
    });
  });
});
