import { mkdtempSync, promises, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createLocalPluginFs } from './local-plugin-fs';

const realRename = promises.rename.bind(promises);

describe('local plugin fs Windows retries', () => {
  it('retries a transient rename collision before reporting failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'plugin-fs-rename-retry-'));
    const fs = createLocalPluginFs(root);
    const rename = vi.spyOn(promises, 'rename');
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    let attempts = 0;
    rename.mockImplementation(async (...args) => {
      attempts++;
      if (process.platform === 'win32' && attempts < 3) {
        throw Object.assign(new Error('file is busy'), { code: 'EBUSY' });
      }
      return realRename(...args);
    });
    try {
      await fs.write('settings.json', 'ok');
      expect(await fs.read('settings.json')).toBe('ok');
      expect(attempts).toBe(3);
    } finally {
      platform.mockRestore();
      rename.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
