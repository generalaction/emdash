import type { Configuration } from 'electron-builder';
import stableConfig from './electron-builder.config.ts';
import {
  APP_ID,
  APP_NAME_LOWER,
  ARTIFACT_PREFIX,
  LINUX_DESKTOP_ID,
  PRODUCT_NAME,
  R2_BASE_URL,
  UPDATE_CHANNEL,
} from './src/core/primitives/app-identity/api/app-identity.canary.ts';

// Canary rehearses the stable packaging: only its identity, icons and channels differ.
const config: Configuration = {
  ...stableConfig,
  appId: APP_ID,
  productName: PRODUCT_NAME,
  executableName: PRODUCT_NAME,
  extraMetadata: {
    // electron-builder names the updater cache after the package, both in app-update.yml and in
    // the NSIS installer. Without its own name, Canary shares and overwrites Stable's cache.
    name: APP_NAME_LOWER,
    // Electron starts with this name and derives the safeStorage key entry (macOS Keychain, Linux
    // Secret Service) from it before the app calls setName(). It must stay the package.json name
    // Canary has always shipped with, or existing installs can no longer decrypt their secrets.
    productName: '@emdash/emdash-desktop',
    desktopName: `${LINUX_DESKTOP_ID}.desktop`,
  },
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
  mac: {
    ...stableConfig.mac,
    icon: 'src/assets/images/emdash/emdash-canary.icns',
  },
  dmg: {
    ...stableConfig.dmg,
    icon: 'src/assets/images/emdash/emdash-canary.icns',
  },
  linux: {
    ...stableConfig.linux,
    executableName: APP_NAME_LOWER,
    icon: 'src/assets/images/emdash/emdash-canary.png',
    desktop: {
      entry: { StartupWMClass: PRODUCT_NAME },
    },
  },
  deb: {
    ...stableConfig.deb,
    packageName: APP_NAME_LOWER,
  },
  rpm: {
    ...stableConfig.rpm,
    packageName: APP_NAME_LOWER,
  },
  win: {
    ...stableConfig.win,
    icon: 'src/assets/images/emdash/emdash-canary.png',
  },
};

export default config;
