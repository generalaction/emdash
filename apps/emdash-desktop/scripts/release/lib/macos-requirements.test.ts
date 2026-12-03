import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Packager } from 'electron-builder';
import { afterEach, describe, expect, it, vi } from 'vitest';
import canaryConfig from '../../../electron-builder.canary.config.ts';
import stableConfig from '../../../electron-builder.config.ts';
import {
  mergeChannelManifest,
  refreshUpdateManifestMetadata,
  updateManifestMinimumSystemVersion,
  versionUpdateManifestUrls,
  withMinimumSystemVersion,
} from './artifacts.ts';
import {
  MACOS_MINIMUM_DARWIN_VERSION,
  MACOS_MINIMUM_VERSION,
  manifestMinimumSystemVersion,
} from './macos-requirements.ts';
import { expectedManifestFiles } from './release-assets.ts';

// electron-updater and its YAML parser are CommonJS. Loading them through one require keeps
// the `os` module object shared, so stubbing `os.release` reaches the updater's check.
const requireApp = createRequire(import.meta.url);
const os = requireApp('node:os') as { release: () => string };
const { AppUpdater } = requireApp('electron-updater/out/AppUpdater.js') as {
  AppUpdater: {
    prototype: { checkIfUpdateSupported(this: unknown, updateInfo: unknown): boolean };
  };
};
const updaterYaml = createRequire(requireApp.resolve('electron-updater'))('js-yaml') as {
  load(content: string): unknown;
};

const macArm64 = [
  'version: 1.2.14',
  'files:',
  '  - url: emdash-arm64.zip',
  '    sha512: arm64-zip',
  '    size: 10',
  '  - url: emdash-arm64.dmg',
  '    sha512: arm64-dmg',
  '    size: 11',
  'path: emdash-arm64.zip',
  'sha512: arm64-zip',
  "releaseDate: '2026-12-03T00:00:00.000Z'",
  '',
].join('\n');
const macX64 = macArm64.replaceAll('arm64', 'x64');
const linux = [
  'version: 1.2.14',
  'files:',
  '  - url: emdash-x86_64.AppImage',
  '    sha512: appimage',
  'path: emdash-x86_64.AppImage',
  'sha512: appimage',
  '',
].join('\n');

/** Runs electron-updater's own system check against a manifest on a given Darwin version. */
function updaterOffersUpdate(manifest: string, darwinVersion: string): boolean {
  vi.spyOn(os, 'release').mockReturnValue(darwinVersion);
  const logger = { info: () => {}, warn: () => {}, error: () => {} };
  return AppUpdater.prototype.checkIfUpdateSupported.call(
    { _logger: logger },
    updaterYaml.load(manifest)
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('macOS minimum system version', () => {
  it('requires macOS 13 in both app bundles', () => {
    expect(MACOS_MINIMUM_VERSION).toBe('13.0');
    expect(stableConfig.mac?.minimumSystemVersion).toBe(MACOS_MINIMUM_VERSION);
    expect(canaryConfig.mac?.minimumSystemVersion).toBe(MACOS_MINIMUM_VERSION);
  });

  it.each([
    ['stable', stableConfig],
    ['canary', canaryConfig],
  ] as const)('passes electron-builder validation for the %s config', async (_channel, config) => {
    const projectDir = dirname(fileURLToPath(new URL('../../../package.json', import.meta.url)));
    const packager = new Packager({ projectDir, config: structuredClone(config) });
    await packager.validateConfig();
    expect(packager.config.mac?.minimumSystemVersion).toBe('13.0');
  });

  it.each(['stable', 'canary'] as const)(
    'applies only to the macOS %s update manifests',
    (channel) => {
      const names = [...expectedManifestFiles(channel).keys()];
      const mac = names.filter((name) => manifestMinimumSystemVersion(name) !== undefined);
      expect(mac.sort()).toEqual(
        channel === 'stable'
          ? ['latest-mac.yml', 'v1-stable-mac.yml']
          : ['canary-mac.yml', 'v1-canary-mac.yml']
      );
      expect(mac.map(manifestMinimumSystemVersion)).toEqual([
        MACOS_MINIMUM_DARWIN_VERSION,
        MACOS_MINIMUM_DARWIN_VERSION,
      ]);
    }
  );

  it('adds the Darwin minimum when the per-architecture macOS manifests are merged', () => {
    const merged = mergeChannelManifest('latest-mac.yml', [macX64, macArm64]);

    expect(updateManifestMinimumSystemVersion(merged)).toBe('22.0.0');
    expect(merged).toContain('\nminimumSystemVersion: 22.0.0\n');
    expect(merged).toContain('url: emdash-x64.zip');
    expect(merged).toContain('url: emdash-arm64.dmg');
  });

  it('leaves Windows and Linux manifests without a minimum', () => {
    const merged = mergeChannelManifest('latest-linux.yml', [linux]);
    expect(updateManifestMinimumSystemVersion(merged)).toBeUndefined();
    expect(merged).not.toContain('minimumSystemVersion');
  });

  it('keeps the minimum through checksum refresh and R2 URL rewriting', () => {
    const merged = mergeChannelManifest('latest-mac.yml', [macX64, macArm64]);
    const refreshed = refreshUpdateManifestMetadata(
      merged,
      new Map(
        ['emdash-x64.zip', 'emdash-x64.dmg', 'emdash-arm64.zip', 'emdash-arm64.dmg'].map((name) => [
          name,
          { sha512: `final-${name}`, size: 42 },
        ])
      )
    );
    const versioned = versionUpdateManifestUrls(
      refreshed,
      'releases/v1.2.14/1-1',
      new Set(['emdash-x64.zip', 'emdash-x64.dmg', 'emdash-arm64.zip', 'emdash-arm64.dmg'])
    );

    expect(updateManifestMinimumSystemVersion(refreshed)).toBe('22.0.0');
    expect(updateManifestMinimumSystemVersion(versioned)).toBe('22.0.0');
  });

  it('is read by electron-updater as a string and hides the update below macOS 13', () => {
    const feed = mergeChannelManifest('latest-mac.yml', [macX64, macArm64]);
    expect(updaterYaml.load(feed)).toMatchObject({ minimumSystemVersion: '22.0.0' });

    // os.release() on macOS 12.7 is Darwin 21.6.0; macOS 13.0 is 22.1.0; macOS 26 is 25.x.
    expect(updaterOffersUpdate(feed, '21.6.0')).toBe(false);
    expect(updaterOffersUpdate(feed, '22.1.0')).toBe(true);
    expect(updaterOffersUpdate(feed, '25.2.0')).toBe(true);
    // A manifest without the field is offered everywhere, which is the bug this prevents.
    expect(updaterOffersUpdate(mergeChannelManifest('latest.yml', [macX64]), '21.6.0')).toBe(true);
  });

  it('rejects a malformed minimum and a non-string value', () => {
    expect(() => withMinimumSystemVersion(macX64, '13')).toThrow('Invalid minimum system version');
    expect(() => updateManifestMinimumSystemVersion(`${macX64}minimumSystemVersion: 22\n`)).toThrow(
      'must be a string'
    );
  });
});
