/**
 * The oldest macOS the packaged app runs on. Electron 44 dropped macOS 12, and Electron 45's
 * own `Info.plist` declares `LSMinimumSystemVersion` 13.0. electron-builder writes this value to
 * the app bundle's `LSMinimumSystemVersion` (`mac.minimumSystemVersion`), so macOS refuses to
 * open a manually installed copy with its "requires macOS 13.0 or later" message.
 */
export const MACOS_MINIMUM_VERSION = '13.0';

/**
 * The same minimum as electron-updater compares it: against `os.release()`, which on macOS is
 * the Darwin kernel version (macOS 12 is Darwin 21, macOS 13 is Darwin 22). An installed app
 * whose system is older than `minimumSystemVersion` in the feed treats the update as not
 * available, so it is never offered and never installed. electron-builder does not write this
 * field, so the release scripts add it to the macOS update manifests.
 */
export const MACOS_MINIMUM_DARWIN_VERSION = '22.0.0';

/**
 * The `minimumSystemVersion` an update manifest must carry: the Darwin minimum for macOS
 * manifests (`latest-mac.yml`, `v1-stable-mac.yml`, `canary-mac.yml`, `v1-canary-mac.yml`)
 * and none for Windows and Linux, where `os.release()` means something else.
 */
export function manifestMinimumSystemVersion(manifestName: string): string | undefined {
  return manifestName.endsWith('-mac.yml') ? MACOS_MINIMUM_DARWIN_VERSION : undefined;
}
