import { describe, expect, it } from 'vitest';
import {
  linuxArtifactName,
  linuxPackageArch,
  objdumpMatchesArch,
  parseLinuxTargets,
  selectLinuxNativeModules,
  unversionedLibraries,
} from './linux-release.ts';

describe('unversionedLibraries', () => {
  it('flags the unversioned zlib name the legacy arm64 AppImage runtime links', () => {
    // NEEDED entries of electron-builder's legacy arm64 AppImage runtime (#3518).
    expect(
      unversionedLibraries([
        'libdl.so.2',
        'libpthread.so.0',
        'libz.so',
        'libc.so.6',
        'ld-linux-aarch64.so.1',
      ])
    ).toEqual(['libz.so']);
  });

  it('accepts versioned names and binaries that link nothing', () => {
    expect(
      unversionedLibraries(['libdl.so.2', 'libpthread.so.0', 'libz.so.1', 'libc.so.6'])
    ).toEqual([]);
    expect(unversionedLibraries([])).toEqual([]);
  });
});

describe('linuxArtifactName', () => {
  it('uses each package format architecture convention', () => {
    expect(linuxArtifactName('emdash', 'x64', 'AppImage')).toBe('emdash-x86_64.AppImage');
    expect(linuxArtifactName('emdash', 'x64', 'deb')).toBe('emdash-amd64.deb');
    expect(linuxArtifactName('emdash', 'x64', 'rpm')).toBe('emdash-x86_64.rpm');
    expect(linuxArtifactName('emdash', 'arm64', 'AppImage')).toBe('emdash-arm64.AppImage');
    expect(linuxArtifactName('emdash', 'arm64', 'deb')).toBe('emdash-arm64.deb');
    expect(linuxArtifactName('emdash', 'arm64', 'rpm')).toBe('emdash-aarch64.rpm');
  });
});

describe('linuxPackageArch', () => {
  it('maps runtime architectures to package metadata architectures', () => {
    expect(linuxPackageArch('x64', 'deb')).toBe('amd64');
    expect(linuxPackageArch('arm64', 'deb')).toBe('arm64');
    expect(linuxPackageArch('x64', 'rpm')).toBe('x86_64');
    expect(linuxPackageArch('arm64', 'rpm')).toBe('aarch64');
  });
});

describe('parseLinuxTargets', () => {
  it('accepts and deduplicates supported targets', () => {
    expect(parseLinuxTargets('AppImage,deb,rpm,deb')).toEqual(['AppImage', 'deb', 'rpm']);
  });

  it('rejects unknown targets', () => {
    expect(parseLinuxTargets('AppImage,snap')).toBeNull();
  });
});

describe('objdumpMatchesArch', () => {
  it('recognizes x64 and arm64 object headers', () => {
    expect(objdumpMatchesArch('architecture: i386:x86-64, flags 0x00000150:', 'x64')).toBe(true);
    expect(objdumpMatchesArch('architecture: aarch64, flags 0x00000150:', 'arm64')).toBe(true);
  });

  it('rejects the wrong architecture', () => {
    expect(objdumpMatchesArch('architecture: i386:x86-64, flags 0x00000150:', 'arm64')).toBe(false);
  });
});

describe('selectLinuxNativeModules', () => {
  const common = [
    '/payload/resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node',
    '/payload/resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node',
  ];

  it('selects runtime-active x64 modules and ignores dormant foreign prebuilds', () => {
    const activeWatcher =
      '/payload/resources/app.asar.unpacked/node_modules/@parcel/watcher-linux-x64-glibc/watcher.node';
    const selection = selectLinuxNativeModules(
      [
        ...common,
        activeWatcher,
        '/payload/resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/pty.node',
        '/payload/resources/app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64/pty.node',
        '/payload/resources/app.asar.unpacked/node_modules/@parcel/watcher-linux-arm64-glibc/watcher.node',
      ],
      'x64'
    );

    expect(selection.selected).toEqual([...common, activeWatcher]);
    expect(selection.missing).toEqual([]);
    expect(selection.duplicates).toEqual([]);
  });

  describe('better-sqlite3', () => {
    const root = '/payload/resources/app.asar.unpacked/node_modules/better-sqlite3';
    const others = [
      '/payload/resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node',
      '/payload/resources/app.asar.unpacked/node_modules/@parcel/watcher-linux-arm64-glibc/watcher.node',
    ];
    // better-sqlite3 13 ships these prebuilds; only linux-<arch> loads on a glibc system.
    const prebuilds = [
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'linuxmusl-arm64',
      'linuxmusl-x64',
      'win32-arm64',
      'win32-x64',
    ].map((target) => `${root}/prebuilds/${target}.node`);

    it('selects the Node-API prebuild for the architecture when nothing was compiled', () => {
      const selection = selectLinuxNativeModules([...prebuilds, ...others], 'arm64');

      expect(selection.selected[0]).toBe(`${root}/prebuilds/linux-arm64.node`);
      expect(selection.missing).toEqual([]);
      expect(selection.duplicates).toEqual([]);
    });

    it('selects a compiled binary over the prebuild, as the module loader does', () => {
      const compiled = `${root}/build/Release/better_sqlite3.node`;
      const debug = `${root}/build/Debug/better_sqlite3.node`;

      expect(
        selectLinuxNativeModules([...prebuilds, compiled, ...others], 'arm64').selected[0]
      ).toBe(compiled);
      expect(
        selectLinuxNativeModules([...prebuilds, compiled, debug, ...others], 'arm64').selected[0]
      ).toBe(debug);
    });

    it('reports the module missing when only foreign or musl prebuilds are present', () => {
      const foreign = prebuilds.filter((file) => !file.endsWith('/linux-arm64.node'));
      const selection = selectLinuxNativeModules([...foreign, ...others], 'arm64');

      expect(selection.missing).toEqual([
        {
          moduleName: 'better-sqlite3',
          pathSuffixes: [
            'node_modules/better-sqlite3/build/Debug/better_sqlite3.node',
            'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
            'node_modules/better-sqlite3/prebuilds/linux-arm64.node',
          ],
        },
      ]);
    });
  });

  describe('node-pty', () => {
    const root = '/payload/resources/app.asar.unpacked/node_modules/node-pty';
    const others = [
      '/payload/resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node',
      '/payload/resources/app.asar.unpacked/node_modules/@parcel/watcher-linux-arm64-glibc/watcher.node',
    ];
    // node-pty 1.2 ships these prebuilds; only linux-<arch> loads on Linux.
    const prebuilds = [
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-arm64',
      'win32-x64',
    ].map((target) => `${root}/prebuilds/${target}/pty.node`);

    it('selects the prebuild for the architecture when nothing was compiled', () => {
      const selection = selectLinuxNativeModules([...prebuilds, ...others], 'arm64');

      expect(selection.selected[1]).toBe(`${root}/prebuilds/linux-arm64/pty.node`);
      expect(selection.missing).toEqual([]);
      expect(selection.duplicates).toEqual([]);
    });

    it('selects a compiled binary over the prebuild, as the module loader does', () => {
      const compiled = `${root}/build/Release/pty.node`;

      expect(
        selectLinuxNativeModules([...prebuilds, compiled, ...others], 'arm64').selected[1]
      ).toBe(compiled);
    });

    it('reports the module missing when only foreign prebuilds are present', () => {
      const foreign = prebuilds.filter((file) => !file.includes('/linux-arm64/'));
      const selection = selectLinuxNativeModules([...foreign, ...others], 'arm64');

      expect(selection.missing.map(({ moduleName }) => moduleName)).toEqual(['node-pty']);
    });
  });

  it('reports missing and duplicate active modules', () => {
    const duplicate = common[0].replace('/payload/', '/other-payload/');
    const selection = selectLinuxNativeModules([...common, duplicate], 'arm64');

    expect(selection.missing.map(({ moduleName }) => moduleName)).toEqual(['@parcel/watcher']);
    expect(selection.duplicates).toHaveLength(1);
    expect(selection.duplicates[0].moduleName).toBe('better-sqlite3');
  });
});
