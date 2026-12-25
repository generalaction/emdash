import type * as ChildProcess from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_HOST_REF, hostRef } from '@emdash/core/primitives/host/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostFileRefFromNativePath,
  hostPathFromNative,
} from '@core/primitives/desktop-runtime/api';
import { OPEN_IN_APPS, type OpenInAppId } from '@core/primitives/open-in-apps/api/open-in-apps';
import { log } from '@main/lib/logger';
import { createInstalledAppDetector } from './installed-apps';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  execFile: vi.fn(),
  spawn: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  lstat: vi.fn(),
  actualStat: undefined as unknown as typeof FsPromises.stat,
  actualRealpath: undefined as unknown as typeof FsPromises.realpath,
  actualLstat: undefined as unknown as typeof FsPromises.lstat,
  launchEnv: {} as NodeJS.ProcessEnv,
  getVersion: vi.fn(() => '1.1.27'),
  openExternal: vi.fn(),
  openPath: vi.fn(),
  showItemInFolder: vi.fn(),
  workspaceGet: vi.fn(),
  filesRealPath: vi.fn(),
  menuPopup: vi.fn(),
  menuBuildFromTemplate: vi.fn((template: Electron.MenuItemConstructorOptions[]) => ({
    popup: mocks.menuPopup,
    template,
  })),
  eventEmit: vi.fn(),
  clipboardWriteText: vi.fn(),
  appDb: {
    select: vi.fn(),
  },
}));

vi.mock('node:child_process', () => ({
  exec: mocks.exec,
  execFile: mocks.execFile,
  spawn: mocks.spawn,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  mocks.actualStat = actual.stat;
  mocks.actualRealpath = actual.realpath;
  mocks.actualLstat = actual.lstat;
  mocks.lstat.mockImplementation(actual.lstat);
  mocks.stat.mockImplementation(actual.stat);
  mocks.realpath.mockImplementation(actual.realpath);
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) => mocks.stat(...args),
    realpath: (...args: Parameters<typeof actual.realpath>) => mocks.realpath(...args),
    lstat: (...args: Parameters<typeof actual.lstat>) => mocks.lstat(...args),
  };
});

vi.mock('electron', () => ({
  app: {
    getVersion: mocks.getVersion,
    quit: vi.fn(),
  },
  clipboard: {
    writeText: mocks.clipboardWriteText,
  },
  dialog: {
    showOpenDialog: vi.fn(),
  },
  shell: {
    openExternal: mocks.openExternal,
    openPath: mocks.openPath,
    showItemInFolder: mocks.showItemInFolder,
  },
  Menu: {
    buildFromTemplate: mocks.menuBuildFromTemplate,
  },
}));

vi.mock('drizzle-orm', () => ({ eq: vi.fn() }));
vi.mock('@main/db/instance', () => ({ getAppDb: () => mocks.appDb }));

vi.mock('@main/host/window', () => ({
  getMainWindow: vi.fn(),
}));

vi.mock('@core/services/app-db/node/schema', () => ({
  sshConnections: {},
}));

vi.mock('@main/lib/logger', () => ({
  log: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('@main/lib/childProcessEnv', () => ({
  buildExternalToolEnv: () => mocks.launchEnv,
}));

const {
  appService,
  WINDOWS_DEAD_ENTRY_MS,
  WINDOWS_EARLY_EXIT_MS,
  WINDOWS_LOOKUP_MS,
  windowsLookupState,
  windowsRoot,
} = await import('./service');
appService.initialize({
  acquireWorkspaceRuntime: mocks.workspaceGet,
  emitHostEvent: mocks.eventEmit,
});

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    ...originalPlatform,
    value: platform,
  });
}

/** File system calls of the fake machine in flight now, and the most at once. */
const machine = { inFlight: 0, most: 0 };

type AppPaths = Partial<Record<'HKCU' | 'HKLM', Record<string, string | null>>>;

/** What `reg export` writes for an App Paths key: UTF-16LE text, REG_EXPAND_SZ as hex bytes. */
function regExport(key: string, value: string | null, extra = ''): Buffer {
  if (value === null) {
    const root = key.startsWith('HKCU') ? 'HKEY_CURRENT_USER' : 'HKEY_LOCAL_MACHINE';
    const text = `\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[${root}${key.slice(4)}]\r\n\r\n${extra}`;
    return Buffer.from(text, 'utf16le');
  }
  const data = value.includes('%')
    ? `hex(2):${[...Buffer.from(`${value}\0`, 'utf16le')]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join(',')
        .replace(/((?:[0-9a-f]{2},){24})/g, '$1\\\r\n  ')}`
    : `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const root = key.startsWith('HKCU') ? 'HKEY_CURRENT_USER' : 'HKEY_LOCAL_MACHINE';
  const text = `\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[${root}${key.slice(4)}]\r\n@=${data}\r\n\r\n${extra}`;
  return Buffer.from(text, 'utf16le');
}

/**
 * A Windows machine for the open-in launch. PATH is `pathDirs` then `C:\\Tools`, which holds
 * `<program>.exe` for the programs in `onPath` (all of them for '*'). Every other path is a
 * folder unless it is in `files`, `aliases` (links only `lstat` sees) or `missing`. App Paths
 * values are exported the way `reg export` writes them.
 */
function windowsMachine(options: {
  onPath: readonly string[] | '*';
  pathDirs?: readonly string[];
  appPaths?: AppPaths;
  files?: readonly string[];
  aliases?: readonly string[];
  /** Links whose target is gone: `stat` fails with ENOENT, `lstat` succeeds. */
  brokenLinks?: readonly string[];
  /** Folders that `stat` refuses with EACCES and `lstat` reports as a folder. */
  lockedFolders?: readonly string[];
  /** Folders whose file system calls never answer, like an unreachable network share. */
  hanging?: readonly string[];
  /** Files that exist but whose `stat` answers only after the given milliseconds. */
  slowFiles?: Record<string, number>;
  /** Folders whose `stat` answers only after the given milliseconds. */
  slowFolders?: Record<string, number>;
  /** Folders that answer, but whose files' calls never answer. */
  hangingFiles?: readonly string[];
  /** Paths whose real path is never answered. */
  hangingRealpath?: readonly string[];
  /** Text `reg export` writes after the key's own section. */
  regExtra?: string;
  missing?: readonly string[];
  /** Paths whose real path differs, such as a junction, a symbolic link or a short name. */
  links?: Record<string, string>;
}) {
  machine.inFlight = 0;
  machine.most = 0;
  mocks.launchEnv = {
    ...mocks.launchEnv,
    PATH: [...(options.pathDirs ?? []), 'C:\\Tools'].join(';'),
  };
  const files = new Set(options.files ?? []);
  const aliases = new Set(options.aliases ?? []);
  const brokenLinks = new Set(options.brokenLinks ?? []);
  const lockedFolders = new Set(options.lockedFolders ?? []);
  const hangs = (file: string) =>
    (options.hanging ?? []).some((dir) => {
      const [f, d] = [file.toLowerCase(), dir.toLowerCase()];
      return f === d || f.startsWith(`${d}\\`);
    }) ||
    (options.hangingFiles ?? []).some((dir) =>
      file.toLowerCase().startsWith(`${dir.toLowerCase()}\\`)
    );
  const never = () => new Promise<never>(() => {});
  const missing = new Set(options.missing ?? []);
  const isFile = (file: string) => {
    const tool = /^C:\\Tools\\([^\\]+)\.exe$/.exec(file)?.[1];
    return files.has(file) || (!!tool && (options.onPath === '*' || options.onPath.includes(tool)));
  };
  mocks.stat.mockImplementation(async (file: string) => {
    if (hangs(file)) return never();
    const delay = options.slowFiles?.[file];
    if (delay !== undefined) {
      await new Promise((done) => setTimeout(done, delay));
      return { isFile: () => true, isDirectory: () => false };
    }
    const folderDelay = options.slowFolders?.[file];
    if (folderDelay !== undefined) {
      await new Promise((done) => setTimeout(done, folderDelay));
      return { isFile: () => false, isDirectory: () => true };
    }
    if (lockedFolders.has(file)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    if (missing.has(file) || brokenLinks.has(file)) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    // As measured for an App Execution Alias: it cannot be opened for reading.
    if (aliases.has(file)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return { isFile: () => isFile(file), isDirectory: () => !isFile(file) };
  });
  mocks.lstat.mockImplementation(async (file: string) => {
    if (hangs(file)) return never();
    if (lockedFolders.has(file)) return { isDirectory: () => true, isSymbolicLink: () => false };
    if (!aliases.has(file) && !brokenLinks.has(file)) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true };
  });
  mocks.realpath.mockImplementation(async (file: string) => {
    if (hangs(file) || options.hangingRealpath?.includes(file)) return never();
    const real = options.links?.[file];
    if (real !== undefined) return real;
    if (aliases.has(file)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    // Paths of this machine that the POSIX tests create stay real.
    if (!/^(?:[A-Za-z]:|\\\\)/.test(file)) return mocks.actualRealpath(file);
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  // Counts the file system calls in flight, and the most at once.
  for (const fake of [mocks.stat, mocks.lstat, mocks.realpath]) {
    const inner = fake.getMockImplementation()!;
    fake.mockImplementation((file: string) => {
      machine.inFlight++;
      machine.most = Math.max(machine.most, machine.inFlight);
      return Promise.resolve(inner(file)).finally(() => machine.inFlight--);
    });
  }
  mocks.execFile.mockImplementation(
    (
      file: string,
      args: string[],
      _options: ExecFileOptions,
      callback: (error: Error | null, stdout: string) => void
    ) => {
      const notFound = () => callback(Object.assign(new Error('not found'), { code: 1 }), '');
      if (file.endsWith('\\reg.exe') && args[0] === 'export') {
        const [root, , program] = /^(HKCU|HKLM)\\(.*)\\(.+)\.exe$/.exec(args[1]!)!.slice(1);
        const value = options.appPaths?.[root as 'HKCU' | 'HKLM']?.[program!];
        if (value === undefined) return notFound();
        writeFileSync(args[2]!, regExport(args[1]!, value, options.regExtra));
        return callback(null, '');
      }
      notFound();
    }
  );
}

describe('AppService.openIn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setPlatform('win32');
    // Windows launches start ComSpec when set; fix it so the expected executable is known.
    vi.stubEnv('ComSpec', 'cmd.exe');
    mocks.launchEnv = {};
    mocks.openPath.mockResolvedValue('');
    mocks.exec.mockImplementation(
      (_command: string, _options: object, callback: (error: Error | null) => void) => {
        callback(null);
      }
    );
    mocks.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      setTimeout(() => {
        child.emit('spawn');
        child.emit('exit', 0);
      }, 0);
      return child;
    });
    // Calls that never answer in a test keep their slots; each test starts with none.
    windowsLookupState.dead.clear();
    windowsLookupState.stuck = 0;
    windowsLookupState.calls = 0;
    windowsLookupState.waiting.length = 0;
    windowsMachine({ onPath: '*' });
    // A plain execFile that succeeds, for the tests that do not launch on Windows.
    const windowsTools = mocks.execFile.getMockImplementation()!;
    mocks.execFile.mockImplementation((file: string, ...rest: unknown[]) => {
      if (/\\reg\.exe$/.test(file)) return windowsTools(file, ...rest);
      const callback = rest.at(-1) as ((error: Error | null, stdout: string) => void) | undefined;
      callback?.(null, '');
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    mocks.stat.mockImplementation(mocks.actualStat);
    mocks.realpath.mockImplementation(mocks.actualRealpath);
    mocks.lstat.mockImplementation(mocks.actualLstat);
    vi.unstubAllEnvs();
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('opens the platform file manager with Electron shell.openPath instead of a shell command', async () => {
    const target = 'C:/Users/Qwenzy/Desktop/ees_ams';

    await appService.openIn({ app: 'finder', path: target });

    expect(mocks.openPath).toHaveBeenCalledWith(target);
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it.each(['kitty', 'alacritty'] as const)(
    'launches the remote %s terminal with a detached process',
    async (app) => {
      setPlatform('linux');
      mocks.appDb.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: async () => [{ host: 'example.test', username: 'dev', port: 22 }],
          }),
        }),
      });

      await appService.openIn({
        app,
        path: '/workspace/task',
        isRemote: true,
        sshConnectionId: 'ssh-1',
      });

      expect(mocks.spawn).toHaveBeenCalledWith(
        app,
        [
          ...(app === 'alacritty' ? ['-e'] : []),
          'ssh',
          'dev@example.test',
          '-o',
          'ControlMaster=no',
          '-o',
          'ControlPath=none',
          '-p',
          '22',
          '-t',
          expect.stringContaining('cd /workspace/task'),
        ],
        expect.objectContaining({ detached: true, stdio: 'ignore' })
      );
      expect(mocks.execFile).not.toHaveBeenCalled();
    }
  );

  describe.each([
    {
      app: 'ghostty',
      prefix: ['-e'],
      macApps: [
        ['-n', '-b', 'com.mitchellh.ghostty'],
        ['-na', 'Ghostty'],
      ],
    },
    {
      app: 'kitty',
      prefix: [],
      macApps: [
        ['-n', '-b', 'net.kovidgoyal.kitty'],
        ['-na', 'kitty'],
      ],
    },
    {
      app: 'alacritty',
      prefix: ['-e'],
      macApps: [
        ['-n', '-b', 'org.alacritty'],
        ['-na', 'Alacritty'],
      ],
    },
    { app: 'kaku', prefix: ['start', '--'], macApps: [['-na', 'Kaku']] },
  ] as const)('remote $app launch', ({ app, prefix, macApps }) => {
    it.each(['darwin', 'linux'] as const)('tries in order on %s', async (platform) => {
      setPlatform(platform);
      mocks.appDb.select.mockReturnValue({
        from: () => ({
          where: () => ({
            limit: async () => [{ host: 'example.test', username: 'dev', port: 2222 }],
          }),
        }),
      });
      // Every attempt fails, so each one is made.
      const attempts: unknown[] = [];
      mocks.execFile.mockImplementation(
        (file: string, args: string[], _options: object, callback: (error: Error) => void) => {
          attempts.push(['execFile', file, args]);
          callback(new Error('not installed'));
        }
      );
      mocks.spawn.mockImplementation((file: string, args: string[]) => {
        attempts.push(['spawn', file, args]);
        const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
        setTimeout(() => child.emit('error', new Error('no such program')), 0);
        return child;
      });

      await expect(
        appService.openIn({
          app,
          path: '/workspace/task',
          isRemote: true,
          sshConnectionId: 'ssh-1',
        })
      ).rejects.toThrow('no such program');

      const command = [
        ...prefix,
        'ssh',
        'dev@example.test',
        '-o',
        'ControlMaster=no',
        '-o',
        'ControlPath=none',
        '-p',
        '2222',
        '-t',
        expect.stringContaining('cd /workspace/task'),
      ];
      expect(attempts).toEqual([
        ...(platform === 'darwin'
          ? macApps.map((macApp) => ['execFile', 'open', [...macApp, '--args', ...command]])
          : []),
        ['spawn', app, command],
      ]);
    });
  });

  it('has a remote launch branch for every app advertised for SSH projects', async () => {
    const remoteApps = Object.values(OPEN_IN_APPS).filter((app) => app.supportsRemote);
    const platformFor = (app: (typeof remoteApps)[number]): NodeJS.Platform => {
      if (app.id === 'terminal' || app.id === 'iterm2' || app.id === 'warp') return 'darwin';
      if (app.platforms.linux) return 'linux';
      return 'darwin';
    };

    mocks.appDb.select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: async () => [{ host: 'example.test', username: 'dev', port: 22 }],
        }),
      }),
    });

    for (const app of remoteApps) {
      setPlatform(platformFor(app));
      await expect(
        appService.openIn({
          app: app.id,
          path: '/workspace/task',
          isRemote: true,
          sshConnectionId: 'ssh-1',
        })
      ).resolves.toBeUndefined();
    }
  });

  it('throws when Electron shell.openPath returns an error message', async () => {
    const target = 'C:/Users/Qwenzy/Desktop/missing';
    mocks.openPath.mockResolvedValueOnce('Path does not exist');

    await expect(appService.openIn({ app: 'finder', path: target })).rejects.toThrow(
      'Path does not exist'
    );
    expect(mocks.openPath).toHaveBeenCalledWith(target);
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      '[open-in] Launch failed',
      expect.objectContaining({ appId: 'finder', platform: 'win32', error: 'Path does not exist' })
    );
  });

  it.each([
    { platform: 'win32', appId: 'visual-studio', appPath: 'D:\\VS Preview\\devenv.exe' },
    { platform: 'darwin', appId: 'android-studio-canary', appPath: "/Apps/Canary '$(literal).app" },
  ] as const)(
    'detects and launches $appId through the same slow lookup',
    async ({ platform, appId, appPath }) => {
      vi.useFakeTimers();
      setPlatform(platform);
      mocks.launchEnv = { 'pRoGrAmFiLeS(x86)': 'D:\\Programs' };
      mocks.execFile.mockImplementation(
        (
          file: string,
          _args: string[],
          options: ExecFileOptions,
          callback: (error: Error | null, stdout: string) => void
        ) => {
          if (file === '/usr/bin/osascript') {
            callback(null, JSON.stringify({ [appId]: false }));
          } else if (file === '/usr/bin/open') {
            callback(null, '');
          } else {
            const timeout = options.timeout ?? Infinity;
            setTimeout(
              () =>
                callback(
                  timeout < 29_000 ? new Error('timed out') : null,
                  `${appPath}\r\n/second/result\r\n`
                ),
              Math.min(timeout, 29_000)
            );
          }
        }
      );
      const detector = createInstalledAppDetector({
        platform,
        apps: [OPEN_IN_APPS[appId]],
        resolveEnv: async () => mocks.launchEnv,
      });
      const detection = detector.check();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(await detection).toEqual({ [appId]: 'detected' });

      const target = "/workspace/a '$(literal)";
      const launch = appService.openIn({ app: appId, path: target });
      await vi.advanceTimersByTimeAsync(29_001);
      await launch;

      const lookupFile =
        platform === 'win32'
          ? 'D:\\Programs\\Microsoft Visual Studio\\Installer\\vswhere.exe'
          : '/usr/bin/mdfind';
      const lookupCalls = mocks.execFile.mock.calls.filter(([file]) => file === lookupFile);
      expect(lookupCalls).toHaveLength(2);
      for (const [, args, options] of lookupCalls) {
        expect(args).toEqual(
          platform === 'win32'
            ? ['-latest', '-property', 'productPath']
            : [OPEN_IN_APPS['android-studio-canary'].platforms.darwin!.mdfindQuery]
        );
        expect(options).toMatchObject({
          env: mocks.launchEnv,
          timeout: 30_000,
          killSignal: 'SIGKILL',
        });
        expect(options.signal).toBeInstanceOf(AbortSignal);
      }
      if (platform === 'win32') {
        expect(mocks.spawn).toHaveBeenCalledWith(appPath, [target], expect.any(Object));
      } else {
        expect(mocks.execFile).toHaveBeenCalledWith(
          '/usr/bin/open',
          ['-a', appPath, target],
          expect.any(Object),
          expect.any(Function)
        );
      }
      expect(mocks.exec).not.toHaveBeenCalled();
      detector.dispose();
    }
  );

  it.each(['empty', 'timeout', 'open failure'] as const)(
    'falls back to Android Studio Preview after a Spotlight %s',
    async (outcome) => {
      setPlatform('darwin');
      mocks.execFile.mockImplementation(
        (
          file: string,
          _args: string[],
          _options: ExecFileOptions,
          callback: (error: Error | null, stdout: string) => void
        ) => {
          if (file === '/usr/bin/open' || outcome === 'timeout') callback(new Error('failed'), '');
          else callback(null, outcome === 'empty' ? '' : '/Apps/Canary.app\n');
        }
      );
      await appService.openIn({ app: 'android-studio-canary', path: '/workspace' });
      expect(mocks.exec).toHaveBeenCalledWith(
        'open -a "Android Studio Preview" \'/workspace\'',
        expect.any(Object),
        expect.any(Function)
      );
      expect(mocks.execFile.mock.calls.filter(([file]) => file === '/usr/bin/mdfind')).toHaveLength(
        1
      );
    }
  );

  it.each([
    {
      platform: 'darwin',
      app: 'terminal',
      name: '{{path_raw}}',
      command: "open -a Terminal '/projects/{{path_raw}}'",
    },
    {
      platform: 'linux',
      app: 'cursor',
      name: "it's {{path_raw}} notes",
      command: "cursor '/projects/it'\\''s {{path_raw}} notes'",
    },
  ] as const)('opens a folder whose name contains placeholder text on $platform', async (row) => {
    setPlatform(row.platform);
    const target = `/projects/${row.name}`;
    await appService.openIn({ app: row.app, path: target });
    if (row.platform === 'linux') {
      expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(
        row.command,
        expect.objectContaining({ cwd: target, detached: true, shell: true, stdio: 'ignore' })
      );
    } else {
      expect(mocks.exec).toHaveBeenCalledExactlyOnceWith(
        row.command,
        expect.objectContaining({ cwd: target }),
        expect.any(Function)
      );
    }
  });

  it('resolves a Linux open-in after the launcher stays running', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    mocks.spawn.mockReturnValue(child);

    const launch = appService.openIn({ app: 'zed', path: '/workspace/project' });
    await vi.advanceTimersByTimeAsync(WINDOWS_EARLY_EXIT_MS);
    await launch;

    expect(mocks.spawn).toHaveBeenCalledWith(
      "zed '/workspace/project' || xdg-open '/workspace/project'",
      expect.objectContaining({
        cwd: '/workspace/project',
        detached: true,
        shell: true,
        stdio: 'ignore',
      })
    );
    expect(child.unref).toHaveBeenCalledOnce();
  });

  it.skipIf(process.platform === 'win32')(
    'opens the default Linux terminal through the shell fallback chain',
    async () => {
      setPlatform('linux');
      const { spawn } = await vi.importActual<typeof ChildProcess>('node:child_process');
      mocks.spawn.mockImplementation(((...args: Parameters<typeof spawn>) =>
        spawn(...args)) as never);
      const bin = await realpath(await mkdtemp(path.join(os.tmpdir(), 'emdash-open-in-terminal-')));
      const launched = path.join(bin, 'launched.log');
      for (const name of ['xdg-terminal-exec', 'user-terminal']) {
        await writeFile(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${launched}"\n`, {
          mode: 0o755,
        });
      }
      mocks.launchEnv = { PATH: bin, TERMINAL: path.join(bin, 'user-terminal') };

      try {
        await appService.openIn({ app: 'terminal', path: bin });
        expect(await readFile(launched, 'utf8')).toBe(`xdg-terminal-exec --dir=${bin}\n`);

        await rm(launched);
        await rm(path.join(bin, 'xdg-terminal-exec'));
        await appService.openIn({ app: 'terminal', path: bin });
        expect(await readFile(launched, 'utf8')).toBe('user-terminal \n');
      } finally {
        await rm(bin, { recursive: true, force: true });
      }
    }
  );

  describe.skipIf(process.platform === 'win32')('macOS launch chains (stub CLIs)', () => {
    let bin: string;
    let launched: string;

    beforeEach(async () => {
      setPlatform('darwin');
      const { exec } = await vi.importActual<typeof ChildProcess>('node:child_process');
      mocks.exec.mockImplementation(exec);
      bin = await realpath(await mkdtemp(path.join(os.tmpdir(), 'emdash-open-in-mac-')));
      launched = path.join(bin, 'launched.log');
      // Only the stubs are on PATH, so an installed app is never started.
      mocks.launchEnv = { PATH: bin };
    });

    afterEach(async () => {
      await rm(bin, { recursive: true, force: true });
    });

    async function stub(name: string): Promise<void> {
      await writeFile(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${launched}"\n`, {
        mode: 0o755,
      });
    }

    // de8f7df2c2 (#522): `open -b` alone does not open the folder in an already running VS Code.
    it('opens VS Code through the code CLI, else a new app instance with the folder', async () => {
      const target = path.join(bin, 'my project');
      await mkdir(target);
      await stub('open');
      await appService.openIn({ app: 'vscode', path: target });
      expect(await readFile(launched, 'utf8')).toBe(
        `open -n -b com.microsoft.VSCode --args ${target}\n`
      );

      await rm(launched);
      await stub('code');
      await appService.openIn({ app: 'vscode', path: target });
      expect(await readFile(launched, 'utf8')).toBe(`code ${target}\n`);
    });

    // aaf16c690c, 6abf359dc1 (#476): the Ghostty CLI does not launch the macOS UI, and a
    // --working-directory flag is overridden by existing windows; open the folder itself.
    // 6abf359dc1 is guarded for its macOS CLI half only; its Linux `--working-directory=` half is
    // not tested (this example runs the macOS chain).
    it('opens the folder in Ghostty through LaunchServices, without a working-directory flag', async () => {
      const target = path.join(bin, 'my project');
      await mkdir(target);
      await stub('open');
      await stub('ghostty');
      await appService.openIn({ app: 'ghostty', path: target });
      expect(await readFile(launched, 'utf8')).toBe(`open -b com.mitchellh.ghostty ${target}\n`);
    });
  });

  // Every `$` sequence that has a meaning in a String.replace replacement string.
  const dollarNames = ["x$'", 'x$`', 'x$&', 'x$$', 'x$1', 'x$<n>', 'x$'];

  it.each(dollarNames)('passes a folder named %s to the POSIX command unchanged', async (name) => {
    setPlatform('linux');
    const target = `/tmp/projects/${name}`;
    // Single-quoted for sh; a quote inside the name is written as '\''.
    const quoted = name.includes("'") ? `'/tmp/projects/x$'\\'''` : `'${target}'`;
    await appService.openIn({ app: 'zed', path: target });
    expect(mocks.spawn).toHaveBeenCalledWith(
      `zed ${quoted} || xdg-open ${quoted}`,
      expect.objectContaining({ cwd: target, detached: true, shell: true, stdio: 'ignore' })
    );
  });

  it.each(dollarNames)(
    'passes a folder named %s to the Windows command unchanged',
    async (name) => {
      setPlatform('win32');
      const target = `C:\\projects\\${name}`;
      await appService.openIn({ app: 'terminal', path: target });
      // The folder reaches cmd only through an environment variable.
      expect(mocks.spawn).toHaveBeenCalledWith(
        'cmd.exe',
        ['/d', '/v:off', '/s', '/c', '""%EMDASH_OPEN_IN_PROGRAM%" -d "%EMDASH_OPEN_IN_PATH%""'],
        expect.objectContaining({
          cwd: 'C:\\Windows',
          env: expect.objectContaining({
            EMDASH_OPEN_IN_PATH: target,
            EMDASH_OPEN_IN_PROGRAM: 'C:\\Tools\\wt.exe',
          }),
          windowsVerbatimArguments: true,
          stdio: 'ignore',
        })
      );
      expect(mocks.exec).not.toHaveBeenCalled();
    }
  );

  it('opens a folder in Warp through its URL, with the folder encoded', async () => {
    setPlatform('darwin');
    mocks.openExternal.mockResolvedValue(undefined);
    await appService.openIn({ app: 'warp', path: '/tmp/projects/a $& b' });
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(
      'warp://action/new_window?path=%2Ftmp%2Fprojects%2Fa%20%24%26%20b'
    );
  });

  describe('Windows launch', () => {
    const folder = 'C:\\projects\\app';
    const program = 'EMDASH_OPEN_IN_PROGRAM';

    // A cmd that keeps running as long as the app it started, like an IDE started directly; with
    // `error`, a cmd that cannot be started; with `exitCode`, a cmd that exits at once.
    function launchedCmd(outcome: { error?: Error; exitCode?: number } = {}) {
      const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
      mocks.spawn.mockImplementation(() => {
        setTimeout(() => {
          if (outcome.error) return child.emit('error', outcome.error);
          child.emit('spawn');
          if (outcome.exitCode !== undefined) child.emit('exit', outcome.exitCode);
        }, 0);
        return child;
      });
      return child;
    }

    function settledWithin(promise: Promise<unknown>, ms: number): Promise<string> {
      return Promise.race([
        promise.then(
          () => 'opened',
          (error: Error) => `failed: ${error.message}`
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve('pending'), ms)),
      ]);
    }

    function launched() {
      return mocks.spawn.mock.calls.map(([file, args, options]) => ({
        file,
        line: (args as string[])[4],
        cwd: (options as { cwd: string }).cwd,
        program: (options as { env: NodeJS.ProcessEnv }).env[program],
      }));
    }

    it('reports success while the app it started stays open, after a short wait', async () => {
      const child = launchedCmd();
      const started = Date.now();
      const launch = appService.openIn({ app: 'intellij-idea', path: folder });
      expect(await settledWithin(launch, 2_000)).toBe('opened');
      expect(Date.now() - started).toBeGreaterThanOrEqual(WINDOWS_EARLY_EXIT_MS - 50);
      expect(mocks.spawn).toHaveBeenCalledWith(
        'cmd.exe',
        ['/d', '/v:off', '/s', '/c', '""%EMDASH_OPEN_IN_PROGRAM%" "%EMDASH_OPEN_IN_PATH%""'],
        expect.objectContaining({
          cwd: 'C:\\Windows',
          env: expect.objectContaining({
            EMDASH_OPEN_IN_PATH: folder,
            EMDASH_OPEN_IN_PROGRAM: 'C:\\Tools\\idea64.exe',
          }),
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: true,
        })
      );
      expect(child.unref).toHaveBeenCalled();
    });

    it('reports a launcher that exits at once with an error', async () => {
      launchedCmd({ exitCode: 1 });
      await expect(appService.openIn({ app: 'zed', path: folder })).rejects.toThrow(
        'Zed could not be started (exit code 1).'
      );
    });

    it('reports a launch that cannot start cmd', async () => {
      launchedCmd({ error: Object.assign(new Error('spawn cmd.exe ENOENT'), { code: 'ENOENT' }) });
      await expect(appService.openIn({ app: 'zed', path: folder })).rejects.toThrow('ENOENT');
    });

    it.each([
      {
        app: 'intellij-idea',
        onPath: ['idea'],
        line: '"%EMDASH_OPEN_IN_PROGRAM%" "%EMDASH_OPEN_IN_PATH%"',
        found: 'C:\\Tools\\idea.exe',
      },
      {
        app: 'terminal',
        onPath: ['cmd'],
        line: 'start "" /D "%EMDASH_OPEN_IN_PATH%" "%EMDASH_OPEN_IN_PROGRAM%" /K',
        found: 'C:\\Tools\\cmd.exe',
      },
      {
        app: 'alacritty',
        onPath: ['alacritty'],
        line: 'start "" "%EMDASH_OPEN_IN_PROGRAM%" --working-directory "%EMDASH_OPEN_IN_PATH%"',
        found: 'C:\\Tools\\alacritty.exe',
      },
      {
        app: 'hyper',
        onPath: ['hyper'],
        line: 'start "" /D "%EMDASH_OPEN_IN_PATH%" "%EMDASH_OPEN_IN_PROGRAM%"',
        found: 'C:\\Tools\\hyper.exe',
      },
    ] as const)('starts only the first $app program Windows finds, by its path', async (row) => {
      windowsMachine({ onPath: row.onPath });
      await appService.openIn({ app: row.app, path: folder });
      expect(launched()).toEqual([
        { file: 'cmd.exe', line: `"${row.line}"`, cwd: 'C:\\Windows', program: row.found },
      ]);
    });

    it.each([
      { app: 'termy', programs: 'termy' },
      { app: 'alacritty', programs: 'alacritty' },
      { app: 'intellij-idea', programs: 'idea64, idea' },
      { app: 'zed', programs: 'zed' },
    ] as const)('reports $app as not installed without starting anything', async (row) => {
      windowsMachine({ onPath: [] });
      launchedCmd();
      const launch = appService.openIn({ app: row.app, path: folder });
      expect(await settledWithin(launch, 1_000)).toBe(
        `failed: ${OPEN_IN_APPS[row.app].label} is not installed (${row.programs} not found).`
      );
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('reads App Paths with reg.exe by full path, from the Windows directory', async () => {
      mocks.launchEnv = { SYSTEMROOT: 'D:\\Win' };
      windowsMachine({
        onPath: [],
        appPaths: { HKLM: { termy: 'C:\\Termy\\termy.exe' } },
        files: ['C:\\Termy\\termy.exe'],
      });
      await appService.openIn({ app: 'termy', path: folder });
      const appPaths = 'Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\termy.exe';
      // Both roots are read, in any order, each by full path from the Windows directory.
      const calls = mocks.execFile.mock.calls.map(([file, args, options]) => [file, args, options]);
      expect(calls).toHaveLength(2);
      expect(calls).toEqual(
        expect.arrayContaining(
          ['HKCU', 'HKLM'].map((root) => [
            'D:\\Win\\System32\\reg.exe',
            ['export', `${root}\\${appPaths}`, expect.any(String), '/y'],
            expect.objectContaining({ cwd: 'D:\\Win', timeout: 10_000, windowsHide: true }),
          ])
        )
      );
      expect(launched()[0]).toMatchObject({ cwd: 'D:\\Win', program: 'C:\\Termy\\termy.exe' });
    });

    it('prefers the App Paths entry of the user over the one of the machine', async () => {
      windowsMachine({
        onPath: [],
        appPaths: { HKCU: { termy: 'C:\\Mine\\termy.exe' }, HKLM: { termy: 'C:\\All\\termy.exe' } },
        files: ['C:\\Mine\\termy.exe', 'C:\\All\\termy.exe'],
      });
      await appService.openIn({ app: 'termy', path: folder });
      expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Mine\\termy.exe' })]);
    });

    it.each(['HKCU', 'HKLM'] as const)(
      'starts the Visual Studio fallback registered under App Paths in %s',
      async (root) => {
        windowsMachine({
          onPath: [],
          appPaths: { [root]: { devenv: '"C:\\VS\\devenv.exe"' } },
          files: ['C:\\VS\\devenv.exe'],
        });
        await appService.openIn({ app: 'visual-studio', path: 'C:/workspace' });
        expect(launched()).toEqual([
          {
            file: 'cmd.exe',
            line: '"start "" "%EMDASH_OPEN_IN_PROGRAM%" "%EMDASH_OPEN_IN_PATH%""',
            cwd: 'C:\\Windows',
            program: 'C:\\VS\\devenv.exe',
          },
        ]);
      }
    );

    it('does not use an App Paths entry whose file is gone', async () => {
      windowsMachine({ onPath: [], appPaths: { HKLM: { devenv: 'C:\\VS\\devenv.exe' } } });
      await expect(
        appService.openIn({ app: 'visual-studio', path: 'C:/workspace' })
      ).rejects.toThrow('Visual Studio is not installed (devenv not found).');
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('uses App Paths only for programs started with start', async () => {
      windowsMachine({
        onPath: [],
        appPaths: { HKLM: { zed: 'C:\\Zed\\zed.exe' } },
        files: ['C:\\Zed\\zed.exe'],
      });
      await expect(appService.openIn({ app: 'zed', path: folder })).rejects.toThrow(
        'Zed is not installed (zed not found).'
      );
    });

    it('skips a PATH entry inside the project folder, in any letter case', async () => {
      windowsMachine({
        onPath: ['code'],
        pathDirs: [folder.toUpperCase()],
        files: [`${folder.toUpperCase()}\\code.cmd`],
      });
      await appService.openIn({ app: 'vscode', path: folder });
      expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
    });

    it('accepts only extensions PATHEXT lists, also when it ends with a separator', async () => {
      mocks.launchEnv = { PATHEXT: '.EXE;.CMD;' };
      windowsMachine({ onPath: ['cmd'], files: ['C:\\Tools\\wt'] });
      await appService.openIn({ app: 'terminal', path: folder });
      expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\cmd.exe' })]);
    });

    it('resolves a relative PATH entry against the Windows directory', async () => {
      windowsMachine({
        onPath: [],
        pathDirs: ['Tools2'],
        files: ['C:\\Windows\\Tools2\\code.cmd'],
      });
      await appService.openIn({ app: 'vscode', path: folder });
      expect(launched()).toEqual([
        expect.objectContaining({ program: 'C:\\Windows\\Tools2\\code.cmd' }),
      ]);
    });

    it('accepts an App Paths value only as a full path', async () => {
      windowsMachine({
        onPath: [],
        appPaths: { HKLM: { devenv: 'devenv.exe' } },
        files: ['devenv.exe'],
      });
      await expect(
        appService.openIn({ app: 'visual-studio', path: 'C:/workspace' })
      ).rejects.toThrow('Visual Studio is not installed (devenv not found).');
    });

    it('finds a program in a PATH entry with non-ASCII letters', async () => {
      const bin = 'C:\\Users\\José\\AppData\\Local\\Programs\\Microsoft VS Code\\bin';
      windowsMachine({ onPath: [], pathDirs: ['C:\\日本\\bin', bin], files: [`${bin}\\code.cmd`] });
      await appService.openIn({ app: 'vscode', path: folder });
      expect(launched()).toEqual([expect.objectContaining({ program: `${bin}\\code.cmd` })]);
    });

    it.each([
      { type: 'REG_SZ', value: 'C:\\日本\\Termy\\termy.exe', path: 'C:\\日本\\Termy\\termy.exe' },
      {
        type: 'REG_EXPAND_SZ',
        value: '%LOCALAPPDATA%\\Programs\\Termy José 日本\\termy.exe',
        path: 'C:\\Users\\José\\AppData\\Local\\Programs\\Termy José 日本\\termy.exe',
      },
    ])('reads an App Paths $type value with non-ASCII letters', async (row) => {
      mocks.launchEnv = { LOCALAPPDATA: 'C:\\Users\\José\\AppData\\Local' };
      windowsMachine({ onPath: [], appPaths: { HKCU: { termy: row.value } }, files: [row.path] });
      await appService.openIn({ app: 'termy', path: folder });
      expect(launched()).toEqual([expect.objectContaining({ program: row.path })]);
    });

    it.each(['EACCES', 'EPERM'])(
      'starts an App Execution Alias that stat refuses with %s, in the folder',
      async (code) => {
        const apps = 'C:\\Users\\José\\AppData\\Local\\Microsoft\\WindowsApps';
        windowsMachine({ onPath: ['cmd'], pathDirs: [apps], aliases: [`${apps}\\wt.exe`] });
        if (code === 'EPERM') {
          const eacces = mocks.stat.getMockImplementation()!;
          mocks.stat.mockImplementation(async (file: string) =>
            eacces(file).catch((error: NodeJS.ErrnoException) => {
              throw error.code === 'EACCES' ? Object.assign(error, { code: 'EPERM' }) : error;
            })
          );
        }
        await appService.openIn({ app: 'terminal', path: folder });
        expect(launched()).toEqual([
          {
            file: 'cmd.exe',
            line: '""%EMDASH_OPEN_IN_PROGRAM%" -d "%EMDASH_OPEN_IN_PATH%""',
            cwd: 'C:\\Windows',
            program: `${apps}\\wt.exe`,
          },
        ]);
        expect(mocks.spawn.mock.calls[0]![2].env.EMDASH_OPEN_IN_PATH).toBe(folder);
      }
    );

    it('opens a network folder in Windows Terminal through its App Execution Alias', async () => {
      const apps = 'C:\\Users\\José\\AppData\\Local\\Microsoft\\WindowsApps';
      windowsMachine({ onPath: [], pathDirs: [apps], aliases: [`${apps}\\wt.exe`] });
      await appService.openIn({ app: 'terminal', path: '\\\\server\\share\\dir' });
      expect(launched()).toEqual([expect.objectContaining({ program: `${apps}\\wt.exe` })]);
    });

    it('does not count a link whose target is gone as installed', async () => {
      windowsMachine({ onPath: ['cmd'], brokenLinks: ['C:\\Tools\\wt.exe'] });
      await appService.openIn({ app: 'terminal', path: folder });
      expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\cmd.exe' })]);
    });

    it('does not let a link whose target is gone hide a later installation', async () => {
      windowsMachine({
        onPath: ['code'],
        pathDirs: ['C:\\Early'],
        brokenLinks: ['C:\\Early\\code.exe'],
      });
      await appService.openIn({ app: 'vscode', path: folder });
      expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
    });

    it('does not count a folder that stat refuses as a program', async () => {
      windowsMachine({
        onPath: ['code'],
        pathDirs: ['C:\\Early'],
        lockedFolders: ['C:\\Early\\code.exe'],
      });
      await appService.openIn({ app: 'vscode', path: folder });
      expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
    });

    it('uses only the default value of the App Paths key itself', async () => {
      const sub =
        '[HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\termy.exe\\sub]\r\n@="C:\\\\Sub\\\\termy.exe"\r\n';
      windowsMachine({
        onPath: [],
        appPaths: { HKCU: { termy: null } },
        regExtra: sub,
        files: ['C:\\Sub\\termy.exe'],
      });
      await expect(appService.openIn({ app: 'termy', path: folder })).rejects.toThrow(
        'Termy is not installed (termy not found).'
      );
    });

    it('ignores an App Paths export larger than 64 KiB', async () => {
      windowsMachine({
        onPath: [],
        appPaths: { HKCU: { termy: 'C:\\Termy\\termy.exe' } },
        regExtra: `"Big"="${'x'.repeat(40_000)}"\r\n`,
        files: ['C:\\Termy\\termy.exe'],
      });
      await expect(appService.openIn({ app: 'termy', path: folder })).rejects.toThrow(
        'Termy is not installed (termy not found).'
      );
    });

    it('finds an app installed after an earlier click found nothing', async () => {
      windowsMachine({ onPath: [] });
      await expect(appService.openIn({ app: 'zed', path: folder })).rejects.toThrow(
        'Zed is not installed'
      );
      windowsMachine({ onPath: ['zed'] });
      await appService.openIn({ app: 'zed', path: folder });
      expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\zed.exe' })]);
    });

    describe('with entries that do not answer', () => {
      // Real I/O (the App Paths export file) still completes; only the clock is fake.
      beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));

      // Lets real I/O run until `ready` holds, then the promise chains after it.
      async function finishRealIo(ready: () => boolean) {
        for (let i = 0; i < 100_000 && !ready(); i++) {
          await new Promise((done) => setImmediate(done));
        }
        expect(ready()).toBe(true);
        for (let i = 0; i < 10; i++) await new Promise((done) => setImmediate(done));
      }

      async function openWithin(app: OpenInAppId, ms: number) {
        return { outcome: await openOn(app, folder, ms) };
      }

      it('asks network entries only after the local ones, and finds a local install at once', async () => {
        windowsMachine({
          onPath: ['code'],
          pathDirs: ['\\\\gone\\share\\bin'],
          hanging: ['\\\\gone\\share\\bin'],
        });
        const { outcome } = await openWithin('vscode', 50);
        expect(outcome).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
        // code is found locally, so no command asks the network entry.
        const asked = mocks.stat.mock.calls.map(([file]) => String(file));
        expect(asked.some((file) => file.startsWith('\\\\gone'))).toBe(false);
      });

      const askedOn = (prefix: string) =>
        mocks.stat.mock.calls.filter(([file]) => String(file).startsWith(prefix)).length;

      async function openOn(app: OpenInAppId, path: string, ms: number) {
        const outcome = appService.openIn({ app, path }).then(
          () => 'opened',
          (error: Error) => `failed: ${error.message}`
        );
        await vi.advanceTimersByTimeAsync(ms);
        return Promise.race([outcome, Promise.resolve('pending')]);
      }

      it('skips a system drive folder that does not answer in 2 s, for a minute', async () => {
        windowsMachine({ onPath: ['code'], pathDirs: ['C:\\NetTools'], hanging: ['C:\\NetTools'] });
        expect((await openWithin('vscode', 1_900)).outcome).toBe('pending');
        await vi.advanceTimersByTimeAsync(300);
        expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
        mocks.spawn.mockClear();
        expect((await openWithin('vscode', 50)).outcome).toBe('opened');
        expect(askedOn('C:\\NetTools')).toBe(1);
        await vi.advanceTimersByTimeAsync(WINDOWS_DEAD_ENTRY_MS);
        await openWithin('vscode', 2_100);
        expect(askedOn('C:\\NetTools')).toBe(2);
      });

      it('never has more than three calls in flight over ten clicks', async () => {
        windowsMachine({
          onPath: ['code'],
          pathDirs: ['C:\\NetTools', 'Y:\\bin', 'Z:\\bin'],
          hanging: ['C:\\NetTools', 'Y:', 'Z:'],
        });
        for (let click = 0; click < 10; click++) await openWithin('vscode', 3_000);
        expect(machine.most).toBeLessThanOrEqual(3);
      });

      it('looks up the project folder real path with two calls stuck elsewhere', async () => {
        windowsMachine({
          onPath: ['code-insiders'],
          pathDirs: ['Y:\\bin', 'Z:\\bin', 'C:\\Link'],
          hanging: ['Y:', 'Z:'],
          files: ['C:\\Link\\code.exe'],
          links: { 'D:\\repo': 'D:\\real\\repo', 'C:\\Link\\code.exe': 'D:\\real\\repo\\code.exe' },
        });
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        expect(windowsLookupState.stuck).toBe(2);
        mocks.spawn.mockClear();
        expect(await openOn('vscode', 'D:\\repo', 500)).toBe('opened');
        expect(mocks.realpath.mock.calls.some(([file]) => file === 'D:\\repo')).toBe(true);
        // C:\Link\code.exe leads into the project, so the next launcher is used.
        expect(launched()).toEqual([
          expect.objectContaining({ program: 'C:\\Tools\\code-insiders.exe' }),
        ]);
      });

      it('opens a healthy project on a drive whose PATH folder did not answer', async () => {
        windowsMachine({ onPath: ['code'], pathDirs: ['D:\\bin'], hanging: ['D:\\bin'] });
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        mocks.spawn.mockClear();
        expect(await openOn('vscode', 'D:\\repo', 500)).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
      });

      it('still asks PATH folders on a drive after the project folder real path timed out', async () => {
        windowsMachine({ onPath: ['code'], hangingRealpath: ['D:\\repo'] });
        await openOn('vscode', 'D:\\repo', 2_100);
        windowsMachine({ onPath: [], pathDirs: ['D:\\bin'], files: ['D:\\bin\\code.exe'] });
        mocks.spawn.mockClear();
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: 'D:\\bin\\code.exe' })]);
      });

      it('starts nothing when the project folder real path does not answer', async () => {
        windowsMachine({ onPath: ['code'], hangingRealpath: ['D:\\repo'] });
        expect(await openOn('vscode', 'D:\\repo', 2_100)).toBe(
          'failed: Could not look for VS Code in time; some PATH folders did not respond.'
        );
        expect(mocks.spawn).not.toHaveBeenCalled();
      });

      it('keeps two calls stuck when drives that answered before stop answering', async () => {
        const dirs = ['W:\\bin', 'X:\\bin', 'Y:\\bin', 'Z:\\bin'];
        windowsMachine({ onPath: ['code'], pathDirs: dirs });
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        windowsMachine({ onPath: ['code'], pathDirs: dirs, hanging: ['W:', 'X:', 'Y:', 'Z:'] });
        mocks.spawn.mockClear();
        expect((await openWithin('vscode', 1_000)).outcome).toBe('opened');
        expect(windowsLookupState.stuck).toBeLessThanOrEqual(2);
        expect(machine.most).toBeLessThanOrEqual(3);
      });

      it('finds a program on the system drive behind two dead drives with the project on D:', async () => {
        windowsMachine({
          onPath: ['code'],
          pathDirs: ['Y:\\bin', 'Z:\\bin'],
          hanging: ['Y:', 'Z:'],
        });
        expect(await openOn('vscode', 'D:\\repo', 500)).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
      });

      it('never has more than three calls in flight behind two dead drives', async () => {
        windowsMachine({
          onPath: ['code'],
          pathDirs: ['Y:\\bin', 'Z:\\bin', 'C:\\Dir0', 'C:\\Dir1'],
          hanging: ['Y:', 'Z:'],
          // Slow enough that their calls overlap the stuck ones.
          slowFolders: { 'C:\\Dir0': 100, 'C:\\Dir1': 100 },
        });
        expect((await openWithin('vscode', 1_000)).outcome).toBe('opened');
        expect(machine.most).toBeLessThanOrEqual(3);
      });

      it('waits for a slow system drive and keeps using it', async () => {
        windowsMachine({ onPath: ['code'], slowFolders: { 'C:\\Tools': 400 } });
        expect((await openWithin('vscode', 300)).outcome).toBe('pending');
        await vi.advanceTimersByTimeAsync(300);
        expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
        expect(windowsLookupState.dead.has('C:')).toBe(false);
      });

      it('opens it on five clicks in a row and after 70 seconds, asking each drive once', async () => {
        windowsMachine({
          onPath: ['code'],
          pathDirs: ['Y:\\bin', 'Z:\\bin'],
          hanging: ['Y:', 'Z:'],
        });
        for (let click = 0; click < 5; click++) {
          mocks.spawn.mockClear();
          expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        }
        expect([askedOn('Y:'), askedOn('Z:')]).toEqual([1, 1]);
        await vi.advanceTimersByTimeAsync(70_000);
        mocks.spawn.mockClear();
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
      });

      it('opens it behind three drives that do not answer, leaving the third alone', async () => {
        windowsMachine({
          onPath: ['code'],
          pathDirs: ['X:\\bin', 'Y:\\bin', 'Z:\\bin'],
          hanging: ['X:', 'Y:', 'Z:'],
        });
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
        // Two calls are stuck, so a drive that never answered is not asked.
        expect(windowsLookupState.stuck).toBe(2);
        expect([askedOn('X:'), askedOn('Y:'), askedOn('Z:')]).toEqual([1, 1, 0]);
      });

      it('says it could not look when the program is only on a drive left alone', async () => {
        windowsMachine({
          onPath: [],
          pathDirs: ['X:\\bin', 'Y:\\bin', 'Z:\\bin'],
          hanging: ['X:', 'Y:'],
          files: ['Z:\\bin\\zed.exe'],
        });
        expect((await openWithin('zed', 500)).outcome).toBe(
          'failed: Could not look for Zed in time; some PATH folders did not respond.'
        );
      });

      it('uses a drive again once it answers after its minute', async () => {
        windowsMachine({ onPath: ['code-insiders'], pathDirs: ['Y:\\bin'], hanging: ['Y:'] });
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        expect(launched()).toEqual([
          expect.objectContaining({ program: 'C:\\Tools\\code-insiders.exe' }),
        ]);
        windowsMachine({
          onPath: ['code-insiders'],
          pathDirs: ['Y:\\bin'],
          files: ['Y:\\bin\\code.exe'],
        });
        await vi.advanceTimersByTimeAsync(WINDOWS_DEAD_ENTRY_MS + 1_000);
        mocks.spawn.mockClear();
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: 'Y:\\bin\\code.exe' })]);
      });

      it('asks a drive that does not answer once for all its PATH entries', async () => {
        windowsMachine({
          onPath: ['code'],
          pathDirs: ['Y:\\a', 'Y:\\b', 'Y:\\c'],
          hanging: ['Y:'],
        });
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        expect(askedOn('Y:')).toBe(1);
      });

      it('moves on when a file check does not answer after its folder did', async () => {
        windowsMachine({ onPath: ['code'], pathDirs: ['Y:\\bin'], hangingFiles: ['Y:\\bin'] });
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
        // The drive is skipped on the next click.
        const before = askedOn('Y:');
        mocks.spawn.mockClear();
        expect((await openWithin('vscode', 500)).outcome).toBe('opened');
        expect(askedOn('Y:')).toBe(before);
      });

      it('treats an extended-length share path as a network entry', async () => {
        const entry = '\\\\?\\UNC\\gone\\share\\bin';
        windowsMachine({ onPath: ['code'], pathDirs: [entry], hanging: [entry] });
        expect((await openWithin('vscode', 100)).outcome).toBe('opened');
        expect(askedOn('\\\\?\\UNC')).toBe(0);
        expect(windowsRoot(entry)).toBe('\\\\gone\\share');
        expect(windowsRoot('\\\\?\\C:\\Tools')).toBe('C:');
        expect(windowsRoot('\\\\Srv\\Share\\x')).toBe('\\\\srv\\share');
      });

      it('asks an entry that does not answer once per click, then skips it for a minute', async () => {
        windowsMachine({ onPath: ['cmd'], pathDirs: ['Z:\\bin'], hanging: ['Z:\\bin'] });
        const asked = () =>
          mocks.stat.mock.calls.map(([file]) => String(file)).filter((f) => f.startsWith('Z:'));
        expect((await openWithin('terminal', WINDOWS_LOOKUP_MS + 100)).outcome).toBe('opened');
        // One check of the entry for both of Terminal's commands, and nothing inside it.
        expect(asked()).toEqual(['Z:\\bin']);

        mocks.spawn.mockClear();
        expect((await openWithin('terminal', 50)).outcome).toBe('opened');
        expect(asked()).toEqual(['Z:\\bin']);

        await vi.advanceTimersByTimeAsync(WINDOWS_DEAD_ENTRY_MS);
        mocks.spawn.mockClear();
        await openWithin('terminal', 50);
        expect(asked()).toEqual(['Z:\\bin', 'Z:\\bin']);
      });

      it('keeps at most two lookup calls in flight, also with an entry that does not answer', async () => {
        const dirs = Array.from({ length: 12 }, (_, i) => `C:\\Dir${i}`);
        windowsMachine({ onPath: ['cmd'], pathDirs: ['Z:\\bin', ...dirs], hanging: ['Z:\\bin'] });
        expect((await openWithin('terminal', WINDOWS_LOOKUP_MS + 100)).outcome).toBe('opened');
        expect(machine.most).toBe(2);
      });

      it('asks no network entry and starts no extra process when the first program is local', async () => {
        windowsMachine({
          onPath: '*',
          pathDirs: ['\\\\gone\\share\\bin'],
          hanging: ['\\\\gone\\share\\bin'],
        });
        expect((await openWithin('terminal', 50)).outcome).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\wt.exe' })]);
        const asked = mocks.stat.mock.calls.map(([file]) => String(file));
        expect(asked.some((file) => file.startsWith('\\\\gone'))).toBe(false);
        expect(mocks.execFile).not.toHaveBeenCalled();
      });

      it('gives App Paths at least a second after the local search used up the lookup time', async () => {
        // Sixty folders that each answer in 200 ms, two at a time, take longer than the limit.
        const slow = Array.from({ length: 60 }, (_, i) => `C:\\Slow${i}`);
        windowsMachine({
          onPath: [],
          pathDirs: slow,
          slowFolders: Object.fromEntries(slow.map((dir) => [dir, 200])),
          appPaths: { HKLM: { termy: 'C:\\Termy\\termy.exe' } },
          files: ['C:\\Termy\\termy.exe'],
        });
        const outcome = appService.openIn({ app: 'termy', path: folder }).then(
          () => 'opened',
          (error: Error) => `failed: ${error.message}`
        );
        await vi.advanceTimersByTimeAsync(WINDOWS_LOOKUP_MS + 10);
        expect(mocks.spawn).not.toHaveBeenCalled();
        const termy = 'C:\\Termy\\termy.exe';
        await finishRealIo(() => mocks.stat.mock.calls.some(([file]) => file === termy));
        await vi.advanceTimersByTimeAsync(100);
        expect(await outcome).toBe('opened');
        expect(launched()).toEqual([expect.objectContaining({ program: termy })]);
      });

      it('opens the installed fallback at the deadline when the first program is not answered', async () => {
        windowsMachine({ onPath: ['cmd'], pathDirs: ['Z:\\bin'], hanging: ['Z:\\bin'] });
        const { outcome } = await openWithin('terminal', WINDOWS_LOOKUP_MS + 100);
        expect(outcome).toBe('opened');
        expect(launched()).toEqual([
          expect.objectContaining({
            line: '"start "" /D "%EMDASH_OPEN_IN_PATH%" "%EMDASH_OPEN_IN_PROGRAM%" /K"',
            program: 'C:\\Tools\\cmd.exe',
          }),
        ]);
      });

      it('prefers a first program found slowly over a second one found at once', async () => {
        windowsMachine({
          onPath: ['code-insiders'],
          pathDirs: ['Y:\\slow'],
          // Slow, but within the patience of one call.
          slowFiles: { 'Y:\\slow\\code.exe': 200 },
        });
        expect((await openWithin('vscode', 150)).outcome).toBe('pending');
        expect(mocks.spawn).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        expect(launched()).toEqual([expect.objectContaining({ program: 'Y:\\slow\\code.exe' })]);
      });

      it('finds an App Paths fallback after a program whose search is not answered', async () => {
        windowsMachine({
          onPath: [],
          pathDirs: ['Z:\\bin'],
          hanging: ['Z:\\bin'],
          appPaths: { HKLM: { cmd: 'C:\\Windows\\System32\\cmd.exe' } },
          files: ['C:\\Windows\\System32\\cmd.exe'],
        });
        const outcome = appService.openIn({ app: 'terminal', path: folder }).then(
          () => 'opened',
          (error: Error) => `failed: ${error.message}`
        );
        // App Paths is read once the local search for cmd has missed.
        await vi.advanceTimersByTimeAsync(300);
        const cmd = 'C:\\Windows\\System32\\cmd.exe';
        await finishRealIo(() => mocks.stat.mock.calls.some(([file]) => file === cmd));
        await vi.advanceTimersByTimeAsync(100);
        expect(await outcome).toBe('opened');
        expect(launched()).toEqual([
          expect.objectContaining({ program: 'C:\\Windows\\System32\\cmd.exe' }),
        ]);
      });

      it('says the search timed out when nothing was found in time', async () => {
        windowsMachine({ onPath: [], pathDirs: ['Z:\\bin'], hanging: ['Z:\\bin'] });
        const { outcome } = await openWithin('zed', WINDOWS_LOOKUP_MS + 100);
        expect(outcome).toBe(
          'failed: Could not look for Zed in time; some PATH folders did not respond.'
        );
        expect(mocks.spawn).not.toHaveBeenCalled();
      });
    });

    it('starts cmd with the current directory left out of program search', async () => {
      await appService.openIn({ app: 'zed', path: folder });
      expect(mocks.spawn.mock.calls[0]![2].env).toMatchObject({
        NoDefaultCurrentDirectoryInExePath: '1',
      });
    });

    it('accepts a program in a folder whose name only starts like the project folder', async () => {
      windowsMachine({
        onPath: [],
        pathDirs: [`${folder}-tools`],
        files: [`${folder}-tools\\code.cmd`],
      });
      await appService.openIn({ app: 'vscode', path: folder });
      expect(launched()).toEqual([
        expect.objectContaining({ program: `${folder}-tools\\code.cmd` }),
      ]);
    });

    it('skips a PATH entry in a network project folder written as an extended-length path', async () => {
      const entry = '\\\\?\\UNC\\server\\share\\dir';
      windowsMachine({
        onPath: ['code'],
        pathDirs: [entry],
        files: [path.win32.resolve(entry, 'code.cmd')],
      });
      await appService.openIn({ app: 'vscode', path: '\\\\server\\share\\dir' });
      expect(launched()).toEqual([expect.objectContaining({ program: 'C:\\Tools\\code.exe' })]);
    });

    it('expands variables in an App Paths value of type REG_EXPAND_SZ', async () => {
      mocks.launchEnv = { ProgramFiles: 'C:\\Program Files' };
      windowsMachine({
        onPath: [],
        appPaths: { HKLM: { devenv: '%ProgramFiles%\\VS\\devenv.exe' } },
        files: ['C:\\Program Files\\VS\\devenv.exe'],
      });
      await appService.openIn({ app: 'visual-studio', path: 'C:/workspace' });
      expect(launched()).toEqual([
        expect.objectContaining({ program: 'C:\\Program Files\\VS\\devenv.exe' }),
      ]);
    });

    it('says the folder was not found instead of looking the app up', async () => {
      windowsMachine({ onPath: '*', missing: [folder] });
      await expect(appService.openIn({ app: 'vscode', path: folder })).rejects.toThrow(
        'VS Code cannot open the folder: folder not found.'
      );
      expect(mocks.execFile).not.toHaveBeenCalled();
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('opens a network folder in a terminal only through a launcher that takes the path', async () => {
      await appService.openIn({ app: 'terminal', path: '\\\\server\\share\\dir' });
      expect(mocks.spawn).toHaveBeenCalledWith(
        'cmd.exe',
        ['/d', '/v:off', '/s', '/c', '""%EMDASH_OPEN_IN_PROGRAM%" -d "%EMDASH_OPEN_IN_PATH%""'],
        expect.objectContaining({
          cwd: 'C:\\Windows',
          env: expect.objectContaining({ EMDASH_OPEN_IN_PATH: '\\\\server\\share\\dir' }),
        })
      );
    });

    it('says so when that launcher is missing for a network folder', async () => {
      windowsMachine({ onPath: ['cmd'] });
      await expect(
        appService.openIn({ app: 'terminal', path: '\\\\server\\share\\dir' })
      ).rejects.toThrow('Terminal could not open the network folder (wt not found).');
      expect(mocks.spawn).not.toHaveBeenCalled();
    });

    it('refuses a network folder for an app that only opens in its working directory', async () => {
      await expect(
        appService.openIn({ app: 'hyper', path: '\\\\server\\share\\dir' })
      ).rejects.toThrow('cannot open a network folder on Windows');
      expect(mocks.spawn).not.toHaveBeenCalled();
    });
  });

  it('falls back to devenv on PATH when vswhere is missing', async () => {
    windowsMachine({ onPath: ['devenv'] });
    await appService.openIn({ app: 'visual-studio', path: 'C:/workspace' });
    expect(mocks.spawn).toHaveBeenCalledWith(
      'cmd.exe',
      ['/d', '/v:off', '/s', '/c', '"start "" "%EMDASH_OPEN_IN_PROGRAM%" "%EMDASH_OPEN_IN_PATH%""'],
      expect.objectContaining({
        env: expect.objectContaining({
          EMDASH_OPEN_IN_PATH: 'C:/workspace',
          EMDASH_OPEN_IN_PROGRAM: 'C:\\Tools\\devenv.exe',
        }),
        stdio: 'ignore',
      })
    );
    // devenv is not started directly: the only process started is cmd.
    expect(mocks.spawn.mock.calls.map(([file]) => file)).toEqual(['cmd.exe']);
  });
});

describe('AppService.getCachedAppVersion', () => {
  it('returns the version Electron reports', async () => {
    await expect(appService.getCachedAppVersion()).resolves.toBe('1.1.27');
  });
});

describe('AppService.listInstalledFonts', () => {
  beforeEach(() => setPlatform('linux'));
  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('returns the last list it read when reading the fonts fails', async () => {
    type Callback = (error: Error | null, stdout?: string) => void;
    mocks.exec.mockImplementationOnce((_command: string, _options: object, callback: Callback) =>
      callback(null, 'Menlo\nArial\n')
    );
    await expect(appService.listInstalledFonts()).resolves.toEqual({
      fonts: ['Arial', 'Menlo'],
      cached: false,
    });

    mocks.exec.mockImplementationOnce((_command: string, _options: object, callback: Callback) =>
      callback(new Error('fc-list failed'))
    );
    await expect(appService.listInstalledFonts()).resolves.toEqual({
      fonts: ['Arial', 'Menlo'],
      cached: true,
      error: 'fc-list failed',
    });
  });
});

describe('AppService.openPath', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens a typed local path outside the home directory without URL string building', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'emdash-open-path-'));
    const filePath = path.join(directory, 'report #100%-資料.pdf');
    try {
      await writeFile(filePath, 'test');
      mocks.openPath.mockResolvedValue('');

      await appService.openPath(hostFileRefFromNativePath(filePath));

      expect(mocks.openPath).toHaveBeenCalledWith(await realpath(filePath));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects a remote file identity before touching the desktop OS', async () => {
    await expect(
      appService.openPath(hostFileRefFromNativePath('/tmp/report.pdf', 'ssh-1'))
    ).rejects.toThrow('only available for local files');
    expect(mocks.openPath).not.toHaveBeenCalled();
  });
});

describe('AppService.showWorkspaceItemInFolder', () => {
  const workspaceRoot = hostPathFromNative('/workspace');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.workspaceGet.mockReturnValue({
      identity: { host: LOCAL_HOST_REF },
      files: {
        root: workspaceRoot,
        client: { fs: { realPath: mocks.filesRealPath } },
      },
      release: vi.fn(),
    });
  });

  it('resolves and reveals a path through the workspace files runtime', async () => {
    const resolvedPath = hostPathFromNative('/workspace/reports/summary.md');
    mocks.filesRealPath.mockResolvedValue({ success: true, data: { path: resolvedPath } });

    const result = await appService.showWorkspaceItemInFolder({
      workspaceId: 'workspace-1',
      relativePath: 'reports/summary.md',
    });

    expect(result).toEqual({ success: true, data: undefined });
    expect(mocks.workspaceGet).toHaveBeenCalledWith('workspace-1');
    expect(mocks.filesRealPath).toHaveBeenCalledWith({
      path: hostPathFromNative('/workspace/reports/summary.md'),
    });
    expect(mocks.showItemInFolder).toHaveBeenCalledWith('/workspace/reports/summary.md');
  });

  it('returns a typed error for paths that are not relative to the workspace', async () => {
    const result = await appService.showWorkspaceItemInFolder({
      workspaceId: 'workspace-1',
      relativePath: '/etc/passwd',
    });

    expect(result).toEqual({
      success: false,
      error: {
        type: 'invalid-path',
        path: '/etc/passwd',
        message: 'Path must be relative',
      },
    });
    expect(mocks.filesRealPath).not.toHaveBeenCalled();
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  });

  it('does not reveal paths rejected by the workspace files runtime', async () => {
    mocks.filesRealPath.mockResolvedValue({
      success: false,
      error: {
        type: 'invalid-path',
        path: 'outside-link',
        message: 'Path resolves outside the workspace root',
      },
    });

    const result = await appService.showWorkspaceItemInFolder({
      workspaceId: 'workspace-1',
      relativePath: 'outside-link',
    });

    expect(result).toEqual({
      success: false,
      error: {
        type: 'invalid-path',
        path: 'outside-link',
        message: 'Path resolves outside the workspace root',
      },
    });
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  });

  it('returns a typed error when the workspace is unavailable', async () => {
    mocks.workspaceGet.mockReturnValue(undefined);

    const result = await appService.showWorkspaceItemInFolder({
      workspaceId: 'missing-workspace',
      relativePath: 'reports/summary.md',
    });

    expect(result).toEqual({
      success: false,
      error: {
        type: 'not_found',
        entity: 'workspace',
        workspaceId: 'missing-workspace',
        message: 'Workspace not found: missing-workspace',
      },
    });
    expect(mocks.filesRealPath).not.toHaveBeenCalled();
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  });

  it('returns a typed error without resolving paths for a remote workspace', async () => {
    const remoteHost = hostRef('remote', 'ssh-connection-1');
    mocks.workspaceGet.mockReturnValue({
      identity: { host: remoteHost },
      files: {
        root: workspaceRoot,
        client: { fs: { realPath: mocks.filesRealPath } },
      },
      release: vi.fn(),
    });

    const result = await appService.showWorkspaceItemInFolder({
      workspaceId: 'remote-workspace',
      relativePath: 'reports/summary.md',
    });

    expect(result).toEqual({
      success: false,
      error: {
        type: 'unsupported_host',
        host: remoteHost,
        message: 'Show in file manager is only available for local workspaces',
      },
    });
    expect(mocks.filesRealPath).not.toHaveBeenCalled();
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  });

  it('throws unexpected Electron shell failures', async () => {
    const resolvedPath = hostPathFromNative('/workspace/reports/summary.md');
    mocks.filesRealPath.mockResolvedValue({ success: true, data: { path: resolvedPath } });
    mocks.showItemInFolder.mockImplementationOnce(() => {
      throw new Error('Electron shell unavailable');
    });

    await expect(
      appService.showWorkspaceItemInFolder({
        workspaceId: 'workspace-1',
        relativePath: 'reports/summary.md',
      })
    ).rejects.toThrow('Electron shell unavailable');
  });
});

describe('AppService.showTerminalContextMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('copies the exact selected terminal text without trimming whitespace', () => {
    appService.showTerminalContextMenu({
      requestId: 'request-1',
      selectionText: '  indented value\n',
      x: 10,
      y: 20,
    });

    const template = mocks.menuBuildFromTemplate.mock.calls[0]?.[0];
    const copyItem = template?.find((item) => item.label === 'Copy');

    expect(copyItem?.enabled).toBe(true);
    copyItem?.click?.({} as Electron.MenuItem, undefined as never, undefined as never);

    expect(mocks.clipboardWriteText).toHaveBeenCalledWith('  indented value\n');
  });

  it('allows copying whitespace-only selections', () => {
    appService.showTerminalContextMenu({
      requestId: 'request-1',
      selectionText: '   ',
      x: 10,
      y: 20,
    });

    const template = mocks.menuBuildFromTemplate.mock.calls[0]?.[0];
    const copyItem = template?.find((item) => item.label === 'Copy');

    expect(copyItem?.enabled).toBe(true);
    copyItem?.click?.({} as Electron.MenuItem, undefined as never, undefined as never);

    expect(mocks.clipboardWriteText).toHaveBeenCalledWith('   ');
  });
});
