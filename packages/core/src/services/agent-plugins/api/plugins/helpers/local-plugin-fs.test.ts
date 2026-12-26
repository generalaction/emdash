import { mkdtempSync, promises, rmSync } from 'node:fs';
import { chmod, lstat, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createLocalPluginFs } from './local-plugin-fs';

const realRename = promises.rename.bind(promises);

describe('local plugin fs Windows retries', () => {
  it('does not retry errors that are not transient', async () => {
    const root = mkdtempSync(join(tmpdir(), 'plugin-fs-non-transient-'));
    const fs = createLocalPluginFs(root);
    await promises.writeFile(join(root, 'settings.json'), 'existing');
    const readFile = vi
      .spyOn(promises, 'readFile')
      .mockRejectedValue(Object.assign(new Error('invalid argument'), { code: 'EINVAL' }));
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      await expect(fs.read('settings.json')).rejects.toMatchObject({ code: 'EINVAL' });
      expect(readFile).toHaveBeenCalledOnce();
    } finally {
      platform.mockRestore();
      readFile.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not retry a directory after its transient read error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'plugin-fs-directory-'));
    const fs = createLocalPluginFs(root);
    const readFile = vi
      .spyOn(promises, 'readFile')
      .mockRejectedValue(Object.assign(new Error('sharing violation'), { code: 'EACCES' }));
    const lstat = vi
      .spyOn(promises, 'lstat')
      .mockResolvedValue({ isDirectory: () => true } as never);
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      await expect(fs.read('settings.json')).rejects.toMatchObject({ code: 'EACCES' });
      expect(readFile).toHaveBeenCalledOnce();
      expect(lstat).toHaveBeenCalledOnce();
    } finally {
      platform.mockRestore();
      readFile.mockRestore();
      lstat.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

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

describe('local plugin fs config writes', () => {
  it('keeps restrictive modes and writes through opted-in symlinks', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'plugin-fs-mode-'));
    const outside = mkdtempSync(join(tmpdir(), 'plugin-fs-target-'));
    try {
      const fs = createLocalPluginFs(root);
      await fs.write('new.json', 'new');
      expect((await lstat(join(root, 'new.json'))).mode & 0o777).toBe(0o600);
      await promises.writeFile(join(outside, 'settings.json'), 'initial');
      await chmod(join(outside, 'settings.json'), 0o600);
      await symlink(join(outside, 'settings.json'), join(root, 'settings.json'));
      const linked = createLocalPluginFs(root, { followLinks: true });
      await linked.write('settings.json', 'updated');
      expect(await readFile(join(outside, 'settings.json'), 'utf8')).toBe('updated');
      expect((await lstat(join(root, 'settings.json'))).isSymbolicLink()).toBe(true);
      expect((await lstat(join(outside, 'settings.json'))).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('copies a backup atomically with the source mode', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'plugin-fs-copy-'));
    try {
      const fs = createLocalPluginFs(root);
      await fs.write('config.toml', '# keep\nvalue = 1\n');
      await chmod(join(root, 'config.toml'), 0o640);
      await fs.copy?.('config.toml', 'config.toml.bak');
      expect(await fs.read('config.toml.bak')).toContain('# keep');
      expect((await lstat(join(root, 'config.toml.bak'))).mode & 0o777).toBe(0o640);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('replaces a dangling backup link without writing outside the root', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'plugin-fs-backup-link-'));
    const outside = mkdtempSync(join(tmpdir(), 'plugin-fs-backup-outside-'));
    try {
      const fs = createLocalPluginFs(root);
      await fs.write('config.toml', '# keep\nvalue = 1\n');
      const outsideTarget = join(outside, 'escaped');
      await symlink(outsideTarget, join(root, 'config.toml.bak'));
      await fs.copy?.('config.toml', 'config.toml.bak');
      expect(await fs.read('config.toml.bak')).toContain('# keep');
      await expect(promises.access(outsideTarget)).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
