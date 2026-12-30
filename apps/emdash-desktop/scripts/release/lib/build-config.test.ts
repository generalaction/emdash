import { mkdir, mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFileMatchers } from 'app-builder-lib/out/fileMatcher';
import { LinuxTargetHelper } from 'app-builder-lib/out/targets/LinuxTargetHelper';
import { AppInfo, LinuxPackager, Packager } from 'electron-builder';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import canaryConfig from '../../../electron-builder.canary.config.ts';
import stableConfig from '../../../electron-builder.config.ts';
import packageJson from '../../../package.json';
import {
  ARM64_APPIMAGE_TOOLSET,
  createReleaseBuildConfig,
  withReleaseArchConfig,
} from './build-config.ts';

const packageFile = fileURLToPath(new URL('../../../package.json', import.meta.url));
const projectDir = dirname(packageFile);

describe.each([
  { channel: 'stable', baseConfig: stableConfig, desktopId: 'Emdash', productName: 'Emdash' },
  {
    channel: 'canary',
    baseConfig: canaryConfig,
    desktopId: 'emdash-canary',
    productName: 'Emdash Canary',
  },
])('$channel Linux desktop identity', ({ channel, baseConfig, desktopId, productName }) => {
  it.each(['local', 'release'])('matches the %s launcher on Wayland and X11', async (mode) => {
    const versionOverride =
      mode === 'release' && channel === 'canary' ? '9.9.9-canary.123' : undefined;
    const config =
      mode === 'release'
        ? createReleaseBuildConfig(
            baseConfig,
            packageJson.devDependencies.electron,
            versionOverride
          )
        : structuredClone(baseConfig);
    const packager = new Packager({ projectDir, config });
    await packager.validateConfig();
    packager._appInfo = new AppInfo(packager, null);
    const linuxPackager = new LinuxPackager(packager);
    // Exercise the builder's desktop generator and merged package metadata without
    // downloading Electron or invoking native Linux packaging tools.
    const helper = new LinuxTargetHelper(linuxPackager);
    const desktopEntry = await helper.computeDesktopEntry(
      linuxPackager.platformSpecificBuildOptions
    );
    const metadata = packager.metadata;

    expect(metadata.desktopName).toBe(`${desktopId}.desktop`);
    expect(helper.getDesktopFileName()).toBe(desktopId);
    expect(helper.getDesktopFileName('different-executable')).toBe(desktopId);
    expect(desktopEntry).toContain(`\nStartupWMClass=${productName}\n`);
    expect(desktopEntry).toContain(`\nName=${productName}\n`);
    expect(config.productName).toBe(productName);
    expect(metadata.version).toBe(versionOverride ?? packageJson.version);
  });
});

describe('updater cache directory', () => {
  async function packagedApp(baseConfig: typeof stableConfig) {
    const config = createReleaseBuildConfig(baseConfig, packageJson.devDependencies.electron);
    const packager = new Packager({ projectDir, config });
    await packager.validateConfig();
    // app-update.yml and the NSIS installer both take the directory from AppInfo.
    return { appInfo: new AppInfo(packager, null), metadata: packager.metadata };
  }

  it('is separate for stable and canary', async () => {
    const stable = await packagedApp(stableConfig);
    const canary = await packagedApp(canaryConfig);
    const devCanary = parse(await readFile(join(projectDir, 'dev-app-update.canary.yml'), 'utf8'));

    // Installed copies already use the stable directory, so it must not move.
    expect(stable.appInfo.updaterCacheDirName).toBe('@emdashemdash-desktop-updater');
    expect(canary.appInfo.updaterCacheDirName).toBe('emdash-canary-updater');
    expect(canary.appInfo.updaterCacheDirName).toBe(devCanary.updaterCacheDirName);
  });

  it.each([
    ['stable', stableConfig, 'com.emdash.stable', 'Emdash'],
    ['canary', canaryConfig, 'com.emdash.canary', 'Emdash Canary'],
  ])('keeps the %s install and safeStorage identity', async (_, baseConfig, id, productName) => {
    const { appInfo, metadata } = await packagedApp(baseConfig);

    // The NSIS GUID and uninstall key derive from the id, the install folder from the file name.
    expect(appInfo.id).toBe(id);
    expect(appInfo.productName).toBe(productName);
    expect(appInfo.productFilename).toBe(productName);
    // Electron's initial app name, which safeStorage keys are stored under.
    expect(metadata.productName ?? metadata.name).toBe('@emdash/emdash-desktop');
  });
});

describe('createReleaseBuildConfig', () => {
  it('isolates nested configuration between architecture builds', () => {
    const original = structuredClone(canaryConfig);
    const first = createReleaseBuildConfig(canaryConfig, packageJson.devDependencies.electron);
    const second = createReleaseBuildConfig(canaryConfig, packageJson.devDependencies.electron);

    expect(first.files).not.toBe(second.files);
    expect(first.extraMetadata).not.toBe(second.extraMetadata);
    expect(first.linux?.desktop?.entry).not.toBe(second.linux?.desktop?.entry);
    expect(canaryConfig).toEqual(original);
  });
});

describe.each([stableConfig, canaryConfig])('withReleaseArchConfig', (baseConfig) => {
  const release = () => createReleaseBuildConfig(baseConfig, packageJson.devDependencies.electron);

  it('selects the static AppImage runtime for arm64 Linux and keeps launcher arguments', () => {
    const config = withReleaseArchConfig(release(), 'linux', 'arm64');

    expect(config.toolsets?.appimage).toBe(ARM64_APPIMAGE_TOOLSET);
    expect(config.appImage?.executableArgs).toEqual(['--no-sandbox']);
    expect({ ...config, toolsets: undefined, appImage: undefined }).toEqual({
      ...release(),
      toolsets: undefined,
      appImage: undefined,
    });
  });

  it.each([
    ['linux', 'x64'],
    ['mac', 'arm64'],
    ['mac', 'x64'],
    ['win', 'x64'],
  ] as const)('leaves %s %s unchanged', (platform, arch) => {
    const config = release();
    expect(withReleaseArchConfig(config, platform, arch)).toBe(config);
  });
});

it.each([stableConfig, canaryConfig])('unpacks TypeScript and Pyright runtime assets', (config) => {
  expect(config.extraResources).toEqual(
    expect.arrayContaining([
      {
        from: 'node_modules/typescript/lib',
        to: 'app.asar.unpacked/node_modules/typescript/lib',
        filter: ['*.d.ts'],
      },
    ])
  );
  expect(config.asarUnpack).toEqual(
    expect.arrayContaining([
      'node_modules/typescript/**',
      'node_modules/typescript-language-server/**',
      'node_modules/pyright/**',
    ])
  );
});

it.each([stableConfig, canaryConfig])(
  'preserves TypeScript standard libraries using resource filters',
  async (config) => {
    const root = await mkdtemp(join(tmpdir(), 'emdash-lsp-assets-'));
    try {
      const lib = join(root, 'node_modules/typescript/lib/lib.d.ts');
      await mkdir(dirname(lib), { recursive: true });
      await writeFile(lib, 'declare const example: string;');
      const matchers = getFileMatchers(config, 'extraResources', join(root, 'resources'), {
        defaultSrc: root,
        macroExpander: (value) => value,
        customBuildOptions: {},
        globalOutDir: join(root, 'out'),
      });
      const matcher = matchers?.find((m) =>
        m.to.endsWith('app.asar.unpacked/node_modules/typescript/lib')
      );
      expect(matcher).toBeDefined();
      expect(matcher?.createFilter()(lib, await stat(lib))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
