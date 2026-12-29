import type * as ChildProcess from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execFile: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>();
  return { ...original, execFile: mocks.execFile };
});
vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }));

const { execFile: realExecFile } = await vi.importActual<typeof ChildProcess>('node:child_process');
const { execFileCommand, listInstalledFontsAll } = await import('./utils');

type Callback = (error: Error | null, stdout: string, stderr: string) => void;

function answerExecFile(stdout: string): void {
  mocks.execFile.mockImplementationOnce(
    (_file: string, _args: string[], _options: object, callback: Callback) =>
      callback(null, stdout, '')
  );
}

beforeEach(() => {
  mocks.execFile.mockReset();
});

describe('execFileCommand', () => {
  it('hides the console window', async () => {
    answerExecFile('');
    await execFileCommand('tool', ['arg']);
    expect(mocks.execFile).toHaveBeenCalledWith(
      'tool',
      ['arg'],
      expect.objectContaining({ windowsHide: true }),
      expect.any(Function)
    );
  });
});

describe('listInstalledFontsAll on Windows', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
    vi.stubEnv('SystemRoot', 'C:\\Windows');
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
    vi.unstubAllEnvs();
  });

  it('reads both registry hives in a hidden Windows PowerShell', async () => {
    answerExecFile('');
    await listInstalledFontsAll();
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    const [file, args, options] = mocks.execFile.mock.calls[0];
    expect(file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(args.slice(0, 2)).toEqual(['-NoProfile', '-Command']);
    expect(args[2]).toContain('[Microsoft.Win32.Registry]::LocalMachine');
    expect(args[2]).toContain('[Microsoft.Win32.Registry]::CurrentUser');
    expect(options).toMatchObject({ windowsHide: true });
  });

  it('drops line endings, empty names and duplicates, and sorts the rest', async () => {
    answerExecFile('Consolas\r\nArial\r\n\r\nCafé日本語\r\nArial\r\n');
    await expect(listInstalledFontsAll()).resolves.toEqual(['Arial', 'Café日本語', 'Consolas']);
  });
});

describe.runIf(process.platform === 'win32')('listInstalledFontsAll with the real registry', () => {
  const fontsSubKey = 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts';
  const userFontsKey = `HKCU\\${fontsSubKey}`;
  const run = promisify(realExecFile);
  const reg = (...args: string[]) => run('reg.exe', args, { windowsHide: true });

  /** Lists the fonts while this user has the named ones registered. */
  async function listWithUserFonts(names: string[], scriptPrefix = '') {
    const outputs: { stdout: string; stderr: string }[] = [];
    mocks.execFile.mockImplementation(
      (file: string, args: string[], options: ChildProcess.ExecFileOptions, callback: Callback) =>
        realExecFile(
          file,
          [...args.slice(0, -1), scriptPrefix + args.at(-1)],
          { ...options, encoding: 'utf8' },
          (error, stdout, stderr) => {
            outputs.push({ stdout, stderr });
            callback(error, stdout, stderr);
          }
        )
    );
    try {
      for (const name of names) {
        await reg('add', userFontsKey, '/v', `${name} (TrueType)`, '/d', 'emdash-test.ttf', '/f');
      }
      return { fonts: await listInstalledFontsAll(), outputs };
    } finally {
      for (const name of names) {
        await reg('delete', userFontsKey, '/v', `${name} (TrueType)`, '/f').catch(() => {});
      }
    }
  }

  it('lists fonts of all users and of this user, with exact non-ASCII names', async () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const names = [`EmdashTestMono-${suffix}`, `EmdashCafé日本語-${suffix}`];
    const { fonts, outputs } = await listWithUserFonts(names);
    expect(fonts).toEqual(expect.arrayContaining(['Arial', ...names]));
    expect(fonts.join('')).not.toMatch(/[\r\n\uFEFF\uFFFD]/);
    expect(outputs).toHaveLength(1);
    expect(outputs[0].stdout.startsWith('\uFEFF')).toBe(false);
    expect(outputs[0].stderr).toBe('');
  }, 120_000);

  it('still lists fonts when policy restricts the language mode', async () => {
    const name = `EmdashTestMono-${process.pid}-${Date.now()}`;
    const { fonts } = await listWithUserFonts(
      [name],
      "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; "
    );
    expect(fonts).toEqual(expect.arrayContaining(['Arial', name]));
  }, 120_000);
});
