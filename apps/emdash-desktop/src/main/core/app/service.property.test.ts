import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type * as OsModule from 'node:os';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Laws for the desktop "open" surface of AppService:
//
// 1. Open in (local, POSIX): for every directory name, the launch command handed to the shell
//    runs the app's CLI with exactly that directory as its one argument and with that directory
//    as its working directory. Checked by running the real command through `/bin/sh` against a
//    stub CLI on PATH.
//    - f98cd86ac0 (#1064): open-in commands ran without `cwd` set to the target directory.
//
// 2. openExternal: for every URL string, Electron's shell.openExternal is reached exactly when
//    the URL parses and its scheme is http or https; every other scheme (file:, javascript:,
//    custom app schemes, ...) is refused.
//    - 4d557372c7 (#1028): app:openExternal accepted any URL: unparseable ones and any protocol,
//      including file://.
//
// 3. Custom notification sound: for every file name and every placement (in home, in a
//    sibling directory that shares home's prefix, outside home, or reached through a symlink in
//    home), the file is read exactly when its real path lies inside the home directory.
//    - f580d40ff1 (#2085): the guard checked the lexical path, so a symlink in home to a file
//      outside home was read.
//    - 6d9e17d383 (#2085): the guard used `relative(home, path).startsWith('..')`, which
//      refused files in home whose names start with `..`.
//
// Run count and seed come from tooling/vitest/setup-fast-check.mjs.

const mocks = vi.hoisted(() => ({
  launchEnv: {} as NodeJS.ProcessEnv,
  home: '/nonexistent-home',
  openExternal: vi.fn(async (_url: string) => {}),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof OsModule>();
  return { ...actual, homedir: () => mocks.home };
});

vi.mock('electron', () => ({
  app: { getAppPath: vi.fn(() => ''), getVersion: vi.fn(() => '1.0.0'), quit: vi.fn() },
  clipboard: { writeText: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openExternal: mocks.openExternal, openPath: vi.fn(), showItemInFolder: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
}));

vi.mock('@main/host/window', () => ({ getMainWindow: vi.fn() }));
vi.mock('@core/services/app-db/node/schema', () => ({ sshConnections: {} }));
vi.mock('@main/lib/logger', () => ({ log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('@main/lib/childProcessEnv', () => ({ buildExternalToolEnv: () => mocks.launchEnv }));

const { appService, buildWindowsOpenCommand, OPEN_IN_PATH_ENV } = await import('./service');
const { OPEN_IN_APPS } = await import('@core/primitives/open-in-apps/api/open-in-apps');

const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'app-service-property-')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const shellChar = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...'abcxyz019.-_'.split('')) },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      ' ',
      '\t',
      '\n',
      "'",
      '"',
      '\\',
      '$',
      '`',
      ';',
      '&',
      '|',
      '(',
      ')',
      '<',
      '>',
      '*',
      '?',
      '[',
      '~',
      '#',
      '!',
      '{',
      '}',
      '..',
      '$(',
      '-'
    ),
  },
  { weight: 1, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) }
);
const fileName = fc
  .string({ unit: shellChar, minLength: 1, maxLength: 12 })
  .filter((name) => !/[/\0]/u.test(name) && name !== '.' && name !== '..');
// Folder names, plus every `$` sequence that has a meaning in a String.replace replacement.
const launchDirectoryName = fc.oneof(
  { weight: 4, arbitrary: fileName },
  { weight: 1, arbitrary: fc.constantFrom("x$'", 'x$`', 'x$&', 'x$$', 'x$1', 'x$<n>', 'x$') }
);

// Each openIn run spawns a real shell; FC_NUM_RUNS=2000 needs more than the default 5 s.
const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('AppService.openIn (local, POSIX)', () => {
  const bin = path.join(scratch, 'bin');
  const launched = path.join(scratch, 'launched');
  let run = 0;

  beforeEach(() => {
    mkdirSync(bin, { recursive: true });
    // Records the working directory, the argument count and the first argument, NUL-separated.
    writeFileSync(
      path.join(bin, 'zed'),
      `#!/bin/sh\nprintf '%s\\000%s\\000%s' "$PWD" "$#" "$1" > "${launched}"\n`,
      { mode: 0o755 }
    );
    // Only the stub is on PATH, so an installed app is never started.
    mocks.launchEnv = { PATH: bin };
  });

  it.skipIf(process.platform === 'win32')(
    'runs the CLI with exactly the target directory as argument and working directory',
    async () => {
      await fc.assert(
        fc.asyncProperty(launchDirectoryName, async (name) => {
          const target = path.join(scratch, 'targets', String(run++), name);
          try {
            mkdirSync(target, { recursive: true });
            rmSync(launched, { force: true });
            await appService.openIn({ app: 'zed', path: target });
            expect(readFileSync(launched, 'utf8').split('\0')).toEqual([target, '1', target]);
          } finally {
            rmSync(target, { recursive: true, force: true });
          }
        }),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});

describe('AppService.openExternal', () => {
  const scheme = fc.constantFrom(
    'http',
    'https',
    'HTTP',
    'HtTpS',
    'file',
    'javascript',
    'mailto',
    'ftp',
    'data',
    'app',
    'vscode',
    'smb',
    'x-custom',
    'http+evil',
    'httpx'
  );
  const url = fc
    .record({
      lead: fc.constantFrom('', ' ', '\t', '\n'),
      scheme,
      separator: fc.constantFrom('://', ':', ':/', ':///'),
      userinfo: fc.constantFrom('', 'user@', 'user:pass@'),
      rest: fc.constantFrom(
        'example.com',
        'example.com/a?b=c#d',
        'localhost:3000',
        '/etc/passwd',
        'alert(1)',
        'C:/Windows',
        '',
        '%zz',
        '[::1]'
      ),
    })
    .map(({ lead, scheme, separator, userinfo, rest }) => ({
      scheme,
      value: `${lead}${scheme}${separator}${userinfo}${rest}`,
    }));

  it('reaches the system browser exactly for parseable http and https URLs', async () => {
    await fc.assert(
      fc.asyncProperty(url, async ({ scheme: generatedScheme, value }) => {
        mocks.openExternal.mockClear();
        const allowed =
          URL.canParse(value) && ['http', 'https'].includes(generatedScheme.toLowerCase());
        const outcome = await appService.openExternal(value).then(
          () => 'opened',
          () => 'refused'
        );
        expect(outcome).toBe(allowed ? 'opened' : 'refused');
        expect(mocks.openExternal.mock.calls).toEqual(allowed ? [[value]] : []);
      })
    );
  });
});

describe('AppService.readAudioFileDataUrl', () => {
  const root = path.join(scratch, 'audio');
  const home = path.join(root, 'home');
  const outside = path.join(root, 'outside');
  let run = 0;

  const placement = fc.constantFrom('home', 'home-subdir', 'sibling', 'outside');
  const access = fc.constantFrom('direct', 'symlink-in-home');
  const audioName = fc
    .tuple(fc.constantFrom('', '.', '..', '...', '..x'), fileName)
    .map(([prefix, name]) => `${prefix}${name}.mp3`)
    .filter((name) => Buffer.byteLength(name) < 200);

  // POSIX only: the generated names use characters Windows does not allow in file names, and
  // creating a symlink on Windows needs extra rights.
  it.skipIf(process.platform === 'win32')(
    'reads a sound file exactly when its real path is inside the home directory',
    async () => {
      await fc.assert(
        fc.asyncProperty(placement, access, audioName, async (where, how, name) => {
          // A fresh home per run; the sibling shares the home path as a string prefix.
          const runHome = path.join(home, String(run++));
          const dirs = {
            home: runHome,
            'home-subdir': path.join(runHome, 'sounds'),
            sibling: `${runHome}-sibling`,
            outside: path.join(outside, path.basename(runHome)),
          };
          mocks.home = runHome;
          const insideHome = where === 'home' || where === 'home-subdir';
          try {
            const directory = dirs[where];
            mkdirSync(directory, { recursive: true });
            mkdirSync(dirs.home, { recursive: true });
            const realFile = path.join(directory, name);
            writeFileSync(realFile, 'sound');
            let requested = realFile;
            if (how === 'symlink-in-home') {
              requested = path.join(dirs.home, `link-${name}`);
              symlinkSync(realFile, requested);
            }
            const outcome = await appService.readAudioFileDataUrl(requested).then(
              (dataUrl) => dataUrl,
              (error: Error) => `refused: ${error.message}`
            );
            expect(outcome).toBe(
              insideHome
                ? `data:audio/mpeg;base64,${Buffer.from('sound').toString('base64')}`
                : 'refused: Audio file must be located within the user home directory'
            );
          } finally {
            for (const dir of Object.values(dirs)) rmSync(dir, { recursive: true, force: true });
          }
        })
      );
    }
  );
});

describe('Windows open-in commands (property)', () => {
  // Every Windows template in the catalog that runs through cmd.
  const windowsTemplates = Object.entries(OPEN_IN_APPS).flatMap(([id, app]) => {
    const commands = app.platforms?.win32?.openCommands;
    return commands?.length ? [{ id, commands }] : [];
  });
  // Folder names built from the characters cmd and Windows programs treat specially.
  const windowsName = fc
    .array(
      fc.constantFrom(
        'a',
        'B',
        '1',
        ' ',
        '&',
        '|',
        '<',
        '>',
        '^',
        '%',
        '!',
        '(',
        ')',
        "'",
        '$',
        ',',
        ';',
        '=',
        '%TEMP%',
        '!TEMP!',
        '\\'
      ),
      { minLength: 1, maxLength: 8 }
    )
    .map((parts) => parts.join(''));
  const windowsTarget = fc
    .tuple(
      fc.constantFrom('C:\\', 'D:\\work\\', '\\\\server\\share\\'),
      windowsName,
      fc.constantFrom('', '\\', '\\\\')
    )
    .map(([root, name, tail]) => `${root}${name}${tail}`);

  it('keeps the folder out of the command text and passes it by variable and working directory', () => {
    fc.assert(
      fc.property(fc.constantFrom(...windowsTemplates), windowsTarget, ({ commands }, target) => {
        const built = buildWindowsOpenCommand(commands, target);
        // The command does not depend on the folder, only on whether it is a network folder.
        const network = target.startsWith('\\\\');
        const reference = buildWindowsOpenCommand(
          commands,
          network ? '\\\\reference\\share' : 'C:\\reference'
        );
        expect(built.args).toEqual(reference.args);
        expect(built.network).toBe(network);
        if (network) {
          // cmd cannot start in a network folder, so every command left must carry the folder.
          const kept = built.args[4]!.slice(1, -1).split(' || ').filter(Boolean);
          expect(kept.length).toBe(commands.length - built.omitted);
          for (const part of kept) expect(part).toContain(`%${OPEN_IN_PATH_ENV}%`);
        }
        expect(built.args.slice(0, 4)).toEqual(['/d', '/v:off', '/s', '/c']);
        expect(built.args[4]).not.toContain('{{');
        // The folder arrives whole, without a trailing backslash (a drive root keeps `\.`).
        expect(built.cwd).toBe(target);
        const bare = target.replace(/\\+$/, '');
        expect(built.folder).toBe(/^[A-Za-z]:$/.test(bare) ? `${bare}\\.` : bare);
        expect(built.folder.endsWith('\\')).toBe(false);
      })
    );
  });

  /**
   * The quote state cmd is in at each reference to the folder variable. It models what
   * `cmd /d /s /c "<line>"` does with its line: `/s` removes the first and the last double quote
   * of the argument, then cmd reads the line left to right, every `"` switching quoting on or
   * off, and `& | < > ^ ( )` acting as operators only while quoting is off. A variable reference
   * is expanded before that reading, so it is safe exactly when the reading is inside quotes
   * where it starts (the reference itself contains no quote). Nested `cmd /c` or `cmd /k`
   * commands, which would read the expanded text a second time, are refused separately.
   */
  function quoteStateAtReferences(arg: string): boolean[] {
    expect([arg[0], arg.at(-1)]).toEqual(['"', '"']);
    const line = arg.slice(1, -1);
    const reference = `%${OPEN_IN_PATH_ENV}%`;
    const states: boolean[] = [];
    let quoted = false;
    for (let i = 0; i < line.length;) {
      if (line.startsWith(reference, i)) {
        states.push(quoted);
        i += reference.length;
      } else {
        if (line[i] === '"') quoted = !quoted;
        i += 1;
      }
    }
    expect(quoted).toBe(false);
    return states;
  }

  it.each(windowsTemplates)('$id: every folder reference is read inside quotes', ({ commands }) => {
    const line = buildWindowsOpenCommand(commands, 'C:\\reference').args[4]!;
    expect(quoteStateAtReferences(line).every((quoted) => quoted)).toBe(true);
    // A nested cmd would read the expanded folder again.
    expect(line).not.toMatch(
      new RegExp(`\\bcmd(?:\\.exe)?\\s+/[ck]\\b.*%${OPEN_IN_PATH_ENV}%`, 'i')
    );
  });

  it.each([
    ['C:\\', 'C:\\.'],
    ['D:\\', 'D:\\.'],
    ['C:', 'C:\\.'],
    ['\\\\server\\share\\', '\\\\server\\share'],
    // An extended-length drive root is the same root; `\\?\C:` alone is not one.
    ['\\\\?\\C:\\', 'C:\\.'],
    ['C:\\work\\\\\\', 'C:\\work'],
  ])('passes %s as the folder %s', (target, folder) => {
    const built = buildWindowsOpenCommand(['code {{path}}'], target);
    expect(built.folder).toBe(folder);
    expect(built.cwd).toBe(target);
  });

  it.each(['C:\\a"b', 'C:\\a\rb', 'C:\\a\nb'])('refuses the folder path %j', (target) => {
    expect(() => buildWindowsOpenCommand(['code {{path}}'], target)).toThrow('Invalid folder path');
  });
});
