import type { ExecFileOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Law: on Windows, for every app, every project folder and every set of files in that folder
// named like the app's programs (any letter case, any spelling of the folder's path on PATH,
// with or without a runnable extension, and App Paths entries that point into it), "Open in"
// starts exactly the program a fixed model picks: the first of the app's commands whose program
// is installed outside the project folder, on PATH or, for a `start` command, under App Paths.
// It starts that program by its full path, through cmd running in the Windows directory, and
// reg.exe runs by its full path from the Windows directory too. Install paths contain
// non-ASCII letters. When no command's program is installed, nothing is started.
//
// Run count and seed come from tooling/vitest/setup-fast-check.mjs.

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
  stat: vi.fn(),
  env: {} as NodeJS.ProcessEnv,
}));

vi.mock('node:child_process', () => ({
  exec: vi.fn(),
  execFile: mocks.execFile,
  spawn: mocks.spawn,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, stat: (file: string) => mocks.stat(file) };
});
vi.mock('electron', () => ({
  app: { getAppPath: vi.fn(() => ''), getVersion: vi.fn(() => '1.0.0'), quit: vi.fn() },
  clipboard: { writeText: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
}));
vi.mock('@main/host/window', () => ({ getMainWindow: vi.fn() }));
vi.mock('@core/services/app-db/node/schema', () => ({ sshConnections: {} }));
vi.mock('@main/lib/logger', () => ({ log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('@main/lib/childProcessEnv', () => ({ buildExternalToolEnv: () => mocks.env }));

const { appService } = await import('./service');
const { OPEN_IN_APPS } = await import('@core/primitives/open-in-apps/api/open-in-apps');

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
  vi.stubEnv('ComSpec', 'C:\\Windows\\System32\\cmd.exe');
});
afterAll(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.unstubAllEnvs();
});

type Install = 'none' | 'path' | 'app-paths';

const apps = Object.entries(OPEN_IN_APPS).flatMap(([id, app]) => {
  const commands = app.platforms.win32?.openCommands;
  if (!commands?.length || app.platforms.win32?.winVswhere) return [];
  // The program each command starts and whether it starts it through `start`.
  const parsed = commands.map((command) => {
    const match = /^(start\s+(?:""\s+)?)?(\S+)/i.exec(command)!;
    return { command, start: Boolean(match[1]), program: match[2]! };
  });
  const programs = [...new Set(parsed.map((p) => p.program))];
  return [{ id: id as keyof typeof OPEN_IN_APPS, parsed, programs }];
});

const folderName = fc
  .array(fc.constantFrom('a', 'B', '1', ' ', '&', '^', '%', '!', '(', "'", 'é', '\\'), {
    minLength: 1,
    maxLength: 8,
  })
  .map((parts) => parts.join(''))
  .filter((name) => /[^\\ ]/.test(name) && !/\\\\/.test(name) && !name.startsWith('\\'));
const target = fc
  .tuple(fc.constantFrom('C:\\work\\', 'D:\\', '\\\\server\\share\\'), folderName, fc.boolean())
  .map(([root, name, slash]) => `${root}${name.replace(/[\\ ]+$/, '')}${slash ? '\\' : ''}`);
// Files in the project folder named like a program: how the folder's path is spelled, the
// letter case, and the extension.
const sameNameFile = fc.record({
  spelling: fc.constantFrom('plain', 'extended', 'parent'),
  upper: fc.boolean(),
  extension: fc.constantFrom('.exe', '.cmd', '.bat', '.com', ''),
});
const scenario = fc.record({
  app: fc.constantFrom(...apps),
  target,
  installs: fc.tuple(
    fc.constantFrom<Install>('none', 'path', 'app-paths'),
    fc.constantFrom<Install>('none', 'path', 'app-paths')
  ),
  sameNameFiles: fc.array(sameNameFile, { maxLength: 3 }),
  appPathsIntoFolder: fc.boolean(),
});

const installedAt = (program: string, install: Install) =>
  install === 'path'
    ? `C:\\Users\\José\\Tools\\${program}.exe`
    : `C:\\Program Files\\日本 ${program}\\${program}.exe`;

/** A path as the file system matches it: resolved, in any letter case. */
const fsKey = (file: string) =>
  path.win32
    .resolve(file.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, ''))
    .toLowerCase();

/** What `reg export` writes for an App Paths key with a REG_SZ default value: UTF-16LE text. */
const regExport = (value: string) =>
  Buffer.from(
    `\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[HKEY]\r\n@="${value.replace(/\\/g, '\\\\')}"\r\n`,
    'utf16le'
  );

describe('Windows open-in launch (property)', () => {
  it('starts the program installed outside the project folder that a fixed model picks', async () => {
    await fc.assert(
      fc.asyncProperty(
        scenario,
        async ({ app, target, installs, sameNameFiles, appPathsIntoFolder }) => {
          mocks.execFile.mockReset();
          mocks.spawn.mockReset();
          const folder = target.replace(/\\+$/, '');
          const install = new Map(app.programs.map((program, i) => [program, installs[i]!]));
          // PATH entries that lead into the project folder, before the real install folder.
          const folderEntries = sameNameFiles.map(({ spelling, upper }) => {
            const base =
              spelling === 'extended'
                ? folder.startsWith('\\\\')
                  ? `\\\\?\\UNC\\${folder.slice(2)}`
                  : `\\\\?\\${folder}`
                : spelling === 'parent'
                  ? `${folder}\\sub\\..`
                  : folder;
            return upper ? base.toUpperCase() : base;
          });
          mocks.env = { PATH: [...folderEntries, 'C:\\Users\\José\\Tools'].join(';') };
          const files = new Set<string>();
          for (const program of app.programs) {
            sameNameFiles.forEach(({ extension }, i) =>
              files.add(fsKey(`${folderEntries[i]}\\${program}${extension}`))
            );
            files.add(fsKey(`${folder}\\${program}.exe`));
            if (install.get(program) !== 'none')
              files.add(fsKey(installedAt(program, install.get(program)!)));
          }
          mocks.stat.mockImplementation(async (file: string) => ({
            isFile: () => files.has(fsKey(file)),
            isDirectory: () => !files.has(fsKey(file)),
          }));
          mocks.execFile.mockImplementation(
            (
              file: string,
              args: string[],
              _options: ExecFileOptions,
              callback: (error: Error | null, stdout: string) => void
            ) => {
              const missing = () =>
                callback(Object.assign(new Error('not found'), { code: 1 }), '');
              if (file === 'C:\\Windows\\System32\\reg.exe' && args[0] === 'export') {
                const [, root, program] = /^(HKCU|HKLM)\\.*\\(.+)\.exe$/.exec(args[1]!)!;
                const value =
                  root === 'HKCU'
                    ? appPathsIntoFolder && `${folder}\\${program}.exe`
                    : install.get(program!) === 'app-paths' && installedAt(program!, 'app-paths');
                if (!value) return missing();
                writeFileSync(args[2]!, regExport(value));
                return callback(null, '');
              }
              missing();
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

          // The model: a network folder keeps only commands that take the folder; the first
          // command whose program is installed in a way that command can find is started.
          const network = target.startsWith('\\\\');
          const usable = app.parsed.filter(({ command }) => !network || command.includes('{{path'));
          const chosen = usable.find(
            ({ start, program }) =>
              install.get(program) === 'path' || (start && install.get(program) === 'app-paths')
          );

          const outcome = await appService.openIn({ app: app.id, path: target }).then(
            () => 'opened',
            (error: Error) => error.message
          );

          for (const [file, , options] of mocks.execFile.mock.calls) {
            expect(file).toBe('C:\\Windows\\System32\\reg.exe');
            expect((options as ExecFileOptions).cwd).toBe('C:\\Windows');
          }
          if (!chosen) {
            expect(outcome).not.toBe('opened');
            expect(mocks.spawn).not.toHaveBeenCalled();
            return;
          }
          expect(outcome).toBe('opened');
          expect(mocks.spawn).toHaveBeenCalledTimes(1);
          const [file, , options] = mocks.spawn.mock.calls[0]!;
          expect(file).toBe('C:\\Windows\\System32\\cmd.exe');
          expect(options.cwd).toBe('C:\\Windows');
          expect(options.env.EMDASH_OPEN_IN_PROGRAM).toBe(
            installedAt(chosen.program, install.get(chosen.program)!)
          );
          expect(options.env.EMDASH_OPEN_IN_PATH).toBe(folder);
        }
      )
    );
  });
});
