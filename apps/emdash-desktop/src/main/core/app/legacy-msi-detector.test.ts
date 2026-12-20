import { describe, expect, it } from 'vitest';
import { detectLegacyMsiInstall } from './legacy-msi-detector';

const installLocation = 'C:\\Users\\test\\AppData\\Local\\Programs\\Emdash';

function registry(...entries: string[]): string {
  return entries.join('\r\n\r\n');
}

function entry(values: string): string {
  return [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Emdash',
    values,
  ].join('\r\n');
}

describe('detectLegacyMsiInstall', () => {
  it('is a no-op off Windows', async () => {
    await expect(
      detectLegacyMsiInstall({ platform: 'linux', installLocation, queryRegistry: async () => '' })
    ).resolves.toBe(false);
  });

  it('detects a matching WindowsInstaller registration', async () => {
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        productName: 'Emdash',
        installLocation,
        queryRegistry: async () =>
          registry(
            entry(
              [
                '    DisplayName    REG_SZ    Emdash 1.2.20',
                `    InstallLocation    REG_SZ    ${installLocation}`,
                '    WindowsInstaller    REG_DWORD    0x1',
              ].join('\r\n')
            )
          ),
      })
    ).resolves.toBe(true);
  });

  it('detects an msiexec uninstall string for the current product and location', async () => {
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        productName: 'Emdash Canary',
        installLocation,
        queryRegistry: async () =>
          entry(
            [
              '    DisplayName    REG_SZ    Emdash Canary 1.2.20',
              `    InstallLocation    REG_SZ    ${installLocation}`,
              '    UninstallString    REG_SZ    MsiExec.exe /X{1234}',
            ].join('\r\n')
          ),
      })
    ).resolves.toBe(true);
  });

  it('rejects unrelated products and locations', async () => {
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        installLocation,
        queryRegistry: async () =>
          registry(
            entry(
              [
                '    DisplayName    REG_SZ    Other App 1.2.20',
                `    InstallLocation    REG_SZ    ${installLocation}`,
                '    WindowsInstaller    REG_DWORD    0x1',
              ].join('\r\n')
            ),
            entry(
              [
                '    DisplayName    REG_SZ    Emdash 1.2.20',
                '    InstallLocation    REG_SZ    C:\\Other\\Emdash',
                '    WindowsInstaller    REG_DWORD    0x1',
              ].join('\r\n')
            )
          ),
      })
    ).resolves.toBe(false);
  });

  it('returns false when the registry cannot be read', async () => {
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        installLocation,
        queryRegistry: async () => {
          throw new Error('reg unavailable');
        },
      })
    ).resolves.toBe(false);
  });
});
