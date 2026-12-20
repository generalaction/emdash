import { describe, expect, it } from 'vitest';
import { detectLegacyMsiInstall } from './legacy-msi-detector';

const installLocation = 'C:\\Users\\test\\AppData\\Local\\Programs\\Emdash';
const uninstallRoot =
  '[HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\';

function registry(...entries: string[]): string {
  return `Windows Registry Editor Version 5.00\r\n\r\n${entries.join('\r\n\r\n')}`;
}

function entry(name: string, values: string): string {
  return `${uninstallRoot}${name}]\r\n${values}`;
}

function stringValue(name: string, value: string): string {
  return `"${name}"="${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function dwordValue(name: string, value: number): string {
  return `"${name}"=dword:${value.toString(16).padStart(8, '0')}`;
}

function expandValue(name: string, value: string): string {
  const bytes = Buffer.from(`${value}\0`, 'utf16le');
  return `"${name}"=hex(2):${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(',')}`;
}

const msiValues = [
  stringValue('DisplayName', 'Emdash 1.2.20'),
  stringValue('InstallLocation', installLocation),
  dwordValue('WindowsInstaller', 1),
].join('\r\n');

const nsisValues = [
  stringValue('DisplayName', 'Emdash 1.2.20'),
  stringValue('UninstallString', `"${installLocation}\\Uninstall Emdash.exe" /S`),
].join('\r\n');

describe('detectLegacyMsiInstall', () => {
  it('is a no-op off Windows', async () => {
    await expect(
      detectLegacyMsiInstall({ platform: 'linux', installLocation, queryRegistry: async () => '' })
    ).resolves.toBe(false);
  });

  it('matches accented and CJK install locations from UTF-16 registry text', async () => {
    const location = 'C:\\Users\\José-测试\\AppData\\Local\\Programs\\Emdash';
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        installLocation: location,
        queryRegistry: async () =>
          registry(
            entry(
              'Emdash-MSI',
              [
                stringValue('DisplayName', 'Emdash 1.2.20'),
                stringValue('InstallLocation', location),
                dwordValue('WindowsInstaller', 1),
              ].join('\r\n')
            ),
            entry(
              'Emdash-NSIS',
              [
                stringValue('DisplayName', 'Emdash 1.2.20'),
                stringValue('UninstallString', `"${location}\\Uninstall Emdash.exe" /S`),
              ].join('\r\n')
            )
          ),
      })
    ).resolves.toBe(true);
  });

  it('expands REG_EXPAND_SZ InstallLocation and parses dword WindowsInstaller', async () => {
    const location = '%LOCALAPPDATA%\\Programs\\Emdash';
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        installLocation: 'C:\\Users\\test\\AppData\\Local\\Programs\\Emdash',
        env: { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
        queryRegistry: async () =>
          registry(
            entry(
              'Emdash-MSI',
              [
                stringValue('DisplayName', 'Emdash 1.2.20'),
                expandValue('InstallLocation', location),
                dwordValue('WindowsInstaller', 1),
              ].join('\r\n')
            ),
            entry('Emdash-NSIS', nsisValues)
          ),
      })
    ).resolves.toBe(true);
  });

  it('detects an msiexec uninstall string with an NSIS uninstaller file', async () => {
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        productName: 'Emdash Canary',
        installLocation,
        queryRegistry: async () =>
          entry(
            'Emdash-Canary-MSI',
            [
              stringValue('DisplayName', 'Emdash Canary 1.2.20'),
              stringValue('InstallLocation', installLocation),
              stringValue('UninstallString', 'MsiExec.exe /X{1234}'),
            ].join('\r\n')
          ),
        hasNsisUninstaller: async () => true,
      })
    ).resolves.toBe(true);
  });

  it('detects a quoted msiexec uninstall string', async () => {
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        installLocation,
        queryRegistry: async () =>
          entry(
            'Emdash-MSI',
            [
              stringValue('DisplayName', 'Emdash 1.2.20'),
              stringValue('InstallLocation', installLocation),
              stringValue('UninstallString', '"C:\\Windows\\System32\\msiexec.exe" /X{1234}'),
            ].join('\r\n')
          ),
        hasNsisUninstaller: async () => true,
      })
    ).resolves.toBe(true);
  });

  it('rejects pure MSI installs without an NSIS entry or uninstaller', async () => {
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        installLocation,
        queryRegistry: async () => registry(entry('Emdash-MSI', msiValues)),
        hasNsisUninstaller: async () => false,
      })
    ).resolves.toBe(false);
  });

  it('accepts MSI and NSIS registry entries at the same location', async () => {
    await expect(
      detectLegacyMsiInstall({
        platform: 'win32',
        installLocation,
        queryRegistry: async () =>
          registry(entry('Emdash-MSI', msiValues), entry('Emdash-NSIS', nsisValues)),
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
              'Other',
              [
                stringValue('DisplayName', 'Other App 1.2.20'),
                stringValue('InstallLocation', installLocation),
                dwordValue('WindowsInstaller', 1),
              ].join('\r\n')
            ),
            entry(
              'WrongPath',
              [
                stringValue('DisplayName', 'Emdash 1.2.20'),
                stringValue('InstallLocation', 'C:\\Other\\Emdash'),
                dwordValue('WindowsInstaller', 1),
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
