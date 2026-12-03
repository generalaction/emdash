import type { Configuration } from 'electron-builder';
import { DEB_DEPENDS, RPM_DEPENDS } from './scripts/release/lib/linux-dependencies.ts';
import { MACOS_MINIMUM_VERSION } from './scripts/release/lib/macos-requirements.ts';
import {
  APP_ID,
  APP_NAME_LOWER,
  ARTIFACT_PREFIX,
  LINUX_DESKTOP_ID,
  PRODUCT_NAME,
  R2_BASE_URL,
  UPDATE_CHANNEL,
} from './src/core/primitives/app-identity/api/app-identity.canary.ts';

const config: Configuration = {
  appId: APP_ID,
  productName: PRODUCT_NAME,
  executableName: PRODUCT_NAME,
  extraMetadata: { desktopName: `${LINUX_DESKTOP_ID}.desktop` },
  directories: { output: 'release' },
  artifactName: `${ARTIFACT_PREFIX}-\${arch}.\${ext}`,
  publish: [
    {
      provider: 'github',
      owner: 'generalaction',
      repo: 'emdash',
      releaseType: 'draft',
      // 'canary' must match the prerelease identifier in scripts/release/lib/version.ts
      // (e.g. 1.1.33-canary.42 -> prerelease id "canary"). electron-updater uses this
      // id to select the matching release from the Atom feed and to construct the
      // channel filename (canary*.yml) it fetches from GitHub.
      channel: 'canary',
    },
    {
      provider: 'generic',
      url: R2_BASE_URL,
      channel: UPDATE_CHANNEL,
    },
  ],
  generateUpdatesFilesForAllChannels: false,
  files: ['out/**/*', 'node_modules/**/*', 'drizzle/**/*'],
  asarUnpack: [
    'out/main/adapters/**',
    'node_modules/better-sqlite3/**',
    'node_modules/node-pty/**',
    'node_modules/@parcel/watcher/**',
    'node_modules/typescript/**',
    'node_modules/typescript-language-server/**',
    'node_modules/pyright/**',
    '**/*.node',
  ],
  // electron-builder removes .d.ts files from node_modules even when unpacked.
  // tsserver reads these standard libraries as runtime data.
  extraResources: [
    {
      from: 'node_modules/typescript/lib',
      to: 'app.asar.unpacked/node_modules/typescript/lib',
      filter: ['*.d.ts'],
    },
  ],
  mac: {
    category: 'public.app-category.developer-tools',
    // LSMinimumSystemVersion; the macOS update feeds carry the matching Darwin version.
    minimumSystemVersion: MACOS_MINIMUM_VERSION,
    hardenedRuntime: true,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    extendInfo: {
      NSMicrophoneUsageDescription:
        'Emdash needs microphone access for voice dictation and voice mode features.',
      NSLocalNetworkUsageDescription:
        'Emdash needs local network access to connect to SSH hosts on your network.',
    },
    target: [
      { target: 'dmg', arch: ['arm64'] },
      { target: 'zip', arch: ['arm64'] },
    ],
    icon: 'src/assets/images/emdash/emdash-canary.icns',
    notarize: false,
  },
  dmg: {
    icon: 'src/assets/images/emdash/emdash-canary.icns',
    background: 'build/dmg-background.tiff',
    window: { width: 530, height: 319 },
    contents: [
      { x: 132, y: 150, type: 'file' },
      { x: 398, y: 150, type: 'link', path: '/Applications' },
    ],
  },
  linux: {
    category: 'Development',
    executableName: APP_NAME_LOWER,
    icon: 'src/assets/images/emdash/emdash-canary.png',
    syncDesktopName: true,
    desktop: {
      entry: { StartupWMClass: PRODUCT_NAME },
    },
    target: [
      { target: 'AppImage', arch: ['x64'] },
      { target: 'deb', arch: ['x64'] },
      { target: 'rpm', arch: ['x64'] },
    ],
  },
  deb: {
    packageName: APP_NAME_LOWER,
    depends: DEB_DEPENDS,
  },
  rpm: {
    packageName: APP_NAME_LOWER,
    depends: RPM_DEPENDS,
  },
  win: {
    icon: 'src/assets/images/emdash/emdash-canary.png',
    target: [
      { target: 'nsis', arch: ['x64'] },
      { target: 'msi', arch: ['x64'] },
    ],
    azureSignOptions: {
      publisherName: 'General Action, Inc.',
      endpoint: 'https://eus.codesigning.azure.net/',
      certificateProfileName: 'emdash-public',
      codeSigningAccountName: 'emdash',
    },
  },
  msi: {
    oneClick: false,
    perMachine: false,
  },
  nsis: {
    differentialPackage: true,
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    perMachine: false,
  },
  npmRebuild: false,
  // Encrypt Chromium's on-disk cookie store (in-app browser logins) with OS-level
  // keys, like Chrome does. One-way: never disable once shipped or existing
  // cookie stores become unreadable.
  electronFuses: {
    enableCookieEncryption: true,
  },
};

export default config;
