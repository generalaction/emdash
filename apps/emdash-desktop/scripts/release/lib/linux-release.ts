export const LINUX_ARCHES = ['x64', 'arm64'] as const;
export const LINUX_TARGETS = ['AppImage', 'deb', 'rpm'] as const;

export type LinuxArch = (typeof LINUX_ARCHES)[number];
export type LinuxTarget = (typeof LINUX_TARGETS)[number];

const ARTIFACT_ARCH: Record<LinuxTarget, Record<LinuxArch, string>> = {
  AppImage: { x64: 'x86_64', arm64: 'arm64' },
  deb: { x64: 'amd64', arm64: 'arm64' },
  rpm: { x64: 'x86_64', arm64: 'aarch64' },
};

const PACKAGE_ARCH: Record<'deb' | 'rpm', Record<LinuxArch, string>> = {
  deb: { x64: 'amd64', arm64: 'arm64' },
  rpm: { x64: 'x86_64', arm64: 'aarch64' },
};

const OBJDUMP_ARCH: Record<LinuxArch, string> = {
  x64: 'i386:x86-64',
  arm64: 'aarch64',
};

interface LinuxNativeModuleRequirement {
  moduleName: string;
  /** Locations in the order the module's loader tries them; the first one present is loaded. */
  pathSuffixes: string[];
}

export interface LinuxNativeModuleSelection {
  selected: string[];
  missing: LinuxNativeModuleRequirement[];
  duplicates: Array<{ moduleName: string; pathSuffix: string; files: string[] }>;
}

function linuxNativeModuleRequirements(arch: LinuxArch): LinuxNativeModuleRequirement[] {
  return [
    {
      moduleName: 'better-sqlite3',
      // lib/binding.js loads a locally compiled binary if there is one, and otherwise the
      // Node-API prebuild the package ships. Since better-sqlite3 13, installing or rebuilding
      // compiles nothing when that prebuild exists, so releases ship the prebuild.
      pathSuffixes: [
        'node_modules/better-sqlite3/build/Debug/better_sqlite3.node',
        'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
        `node_modules/better-sqlite3/prebuilds/linux-${arch}.node`,
      ],
    },
    {
      moduleName: 'node-pty',
      // lib/utils.js tries build/Release, then build/Debug, then the prebuild for the platform.
      // Desktop releases rebuild node-pty from source; installs without a build load the prebuild.
      pathSuffixes: [
        'node_modules/node-pty/build/Release/pty.node',
        'node_modules/node-pty/build/Debug/pty.node',
        `node_modules/node-pty/prebuilds/linux-${arch}/pty.node`,
      ],
    },
    {
      moduleName: '@parcel/watcher',
      pathSuffixes: [`node_modules/@parcel/watcher-linux-${arch}-glibc/watcher.node`],
    },
  ];
}

export function isLinuxArch(value: string): value is LinuxArch {
  return LINUX_ARCHES.some((arch) => arch === value);
}

export function parseLinuxTargets(value: string): LinuxTarget[] | null {
  const targets = value.split(',');
  if (
    targets.length === 0 ||
    targets.some((target) => !LINUX_TARGETS.some((knownTarget) => knownTarget === target))
  ) {
    return null;
  }
  return [...new Set(targets)] as LinuxTarget[];
}

export function linuxArtifactName(prefix: string, arch: LinuxArch, target: LinuxTarget): string {
  return `${prefix}-${ARTIFACT_ARCH[target][arch]}.${target}`;
}

export function linuxPackageArch(arch: LinuxArch, target: 'deb' | 'rpm'): string {
  return PACKAGE_ARCH[target][arch];
}

export function objdumpArch(arch: LinuxArch): string {
  return OBJDUMP_ARCH[arch];
}

export function objdumpMatchesArch(output: string, arch: LinuxArch): boolean {
  const architecture = output.match(/architecture:\s*([^,\n]+)/)?.[1]?.trim();
  return architecture === objdumpArch(arch);
}

/**
 * Returns linked library names without a SONAME version, such as `libz.so`. Distributions ship the
 * unversioned name only in `-dev` packages, so a binary that needs one fails to start on a normal
 * desktop install.
 */
export function unversionedLibraries(needed: readonly string[]): string[] {
  return needed.filter((library) => !/\.so\.\d/.test(library));
}

/**
 * Selects the native binary each module loads on Linux at runtime. Some dependencies ship dormant
 * Darwin, Windows and musl prebuilds in the package; validating those against the Linux
 * architecture would reject an otherwise correct release.
 */
export function selectLinuxNativeModules(
  files: readonly string[],
  arch: LinuxArch
): LinuxNativeModuleSelection {
  const normalized = files.map((file) => ({ file, normalized: file.replaceAll('\\', '/') }));
  const selected: string[] = [];
  const missing: LinuxNativeModuleRequirement[] = [];
  const duplicates: LinuxNativeModuleSelection['duplicates'] = [];

  for (const requirement of linuxNativeModuleRequirements(arch)) {
    let found = false;
    for (const pathSuffix of requirement.pathSuffixes) {
      const matches = normalized
        .filter(({ normalized: file }) => file === pathSuffix || file.endsWith(`/${pathSuffix}`))
        .map(({ file }) => file);
      if (matches.length === 0) continue;
      if (matches.length > 1) {
        duplicates.push({ moduleName: requirement.moduleName, pathSuffix, files: matches });
      } else selected.push(matches[0]);
      found = true;
      break;
    }
    if (!found) missing.push(requirement);
  }

  return { selected, missing, duplicates };
}
