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

describe('local plugin fs writes', () => {
  it('keeps a 0600 file private and creates new files privately', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'plugin-fs-mode-'));
    try {
      const fs = createLocalPluginFs(root);
      await fs.write('settings.json', 'initial');
      await promises.chmod(join(root, 'settings.json'), 0o600);
      await fs.write('settings.json', 'updated');
      expect((await promises.lstat(join(root, 'settings.json'))).mode & 0o777).toBe(0o600);
      await fs.write('new.json', 'new');
      expect((await promises.lstat(join(root, 'new.json'))).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes through an opted-in symlink and keeps the link', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'plugin-fs-link-'));
    const outside = mkdtempSync(join(tmpdir(), 'plugin-fs-target-'));
    try {
      await promises.writeFile(join(outside, 'settings.json'), 'initial');
      await promises.chmod(join(outside, 'settings.json'), 0o600);
      await promises.symlink(join(outside, 'settings.json'), join(root, 'settings.json'));
      const fs = createLocalPluginFs(root, { followLinks: true });
      await fs.write('settings.json', 'updated');
      expect(await fs.read('settings.json')).toBe('updated');
      expect(await promises.readFile(join(outside, 'settings.json'), 'utf8')).toBe('updated');
      expect((await promises.lstat(join(root, 'settings.json'))).isSymbolicLink()).toBe(true);
      expect((await promises.lstat(join(outside, 'settings.json'))).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('does not write through a symlink by default', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'plugin-fs-link-off-'));
    const outside = mkdtempSync(join(tmpdir(), 'plugin-fs-target-off-'));
    try {
      await promises.writeFile(join(outside, 'settings.json'), 'initial');
      await promises.symlink(join(outside, 'settings.json'), join(root, 'settings.json'));
      const fs = createLocalPluginFs(root);
      await fs.write('settings.json', 'updated');
      expect(await promises.readFile(join(outside, 'settings.json'), 'utf8')).toBe('initial');
      expect((await promises.lstat(join(root, 'settings.json'))).isSymbolicLink()).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
