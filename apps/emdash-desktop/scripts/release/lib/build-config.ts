import type { Configuration } from 'electron-builder';

/**
 * AppImage toolset for arm64 Linux builds. electron-builder's default "0.0.0" toolset ships an
 * arm64 runtime linked against the unversioned `libz.so`, which only zlib's `-dev` package
 * provides, so the AppImage fails to start on a stock Debian or Ubuntu install (#3518,
 * AppImage/AppImageKit#964). "1.0.3" uses the static type-2 runtime, which links nothing. x64
 * keeps the default toolset, whose runtime links `libz.so.1`.
 */
export const ARM64_APPIMAGE_TOOLSET = '1.0.3';

export function createReleaseBuildConfig(
  baseConfig: Configuration,
  electronVersion: string,
  versionOverride?: string
): Configuration {
  // electron-builder mutates config.files while normalizing it. Each architecture
  // needs its own copy, including nested metadata and platform configuration.
  const config = structuredClone(baseConfig);
  return {
    ...config,
    electronVersion,
    npmRebuild: false,
    ...(versionOverride === undefined
      ? {}
      : { extraMetadata: { ...config.extraMetadata, version: versionOverride } }),
  };
}

/** Applies per-architecture packaging settings for one release build. */
export function withReleaseArchConfig(
  config: Configuration,
  platform: string,
  arch: 'x64' | 'arm64'
): Configuration {
  if (platform !== 'linux' || arch !== 'arm64') return config;
  return {
    ...config,
    toolsets: { ...config.toolsets, appimage: ARM64_APPIMAGE_TOOLSET },
    appImage: {
      ...config.appImage,
      // The default toolset puts `--no-sandbox` in the AppImage desktop entry; other toolsets
      // drop it. Keep the launcher arguments the same as before.
      executableArgs: config.appImage?.executableArgs ?? ['--no-sandbox'],
    },
  };
}
