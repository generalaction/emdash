import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GIT_EXECUTABLE, getGitExecutable, resolveGitBin, runLocalCommand } from './exec';

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));

vi.mock('node:child_process', () => ({ execFile: execFileMock }));

const originalPlatform = process.platform;
let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'emdash-git-bin-'));
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform });
  fs.rmSync(tempDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

function executableGit(directory: string, filename = 'git'): string {
  fs.mkdirSync(directory, { recursive: true });
  const gitPath = path.join(directory, filename);
  fs.writeFileSync(gitPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return gitPath;
}

describe('resolveGitBin', () => {
  it('prefers explicit GIT_PATH over PATH git', () => {
    const pathGit = executableGit(path.join(tempDir, 'path-bin'));
    const explicitGit = executableGit(path.join(tempDir, 'explicit-bin'));

    expect(resolveGitBin({ GIT_PATH: explicitGit, PATH: path.dirname(pathGit) })).toBe(explicitGit);
  });

  it('prefers PATH git before hardcoded fallbacks', () => {
    const pathGit = executableGit(path.join(tempDir, 'path-bin'));

    expect(resolveGitBin({ PATH: path.dirname(pathGit) })).toBe(pathGit);
  });

  it('skips invalid explicit GIT_PATH and falls back to PATH git', () => {
    const pathGit = executableGit(path.join(tempDir, 'path-bin'));

    expect(resolveGitBin({ GIT_PATH: '/does/not/exist', PATH: path.dirname(pathGit) })).toBe(
      pathGit
    );
  });

  it('finds PATHEXT executables on Windows PATH', () => {
    setPlatform('win32');
    const pathGit = 'C:\\path-bin\\git.exe';
    vi.spyOn(fs, 'statSync').mockImplementation((candidate) => {
      if (candidate === pathGit) return { isFile: () => true } as fs.Stats;
      return undefined as never;
    });
    vi.spyOn(fs, 'existsSync').mockImplementation((candidate) => candidate === pathGit);

    expect(resolveGitBin({ PATH: 'C:\\path-bin', PATHEXT: '.exe' })).toBe(pathGit);
  });

  it('skips relative and drive-relative Windows PATH entries', () => {
    setPlatform('win32');
    const statSync = vi.spyOn(fs, 'statSync');
    const existsSync = vi.spyOn(fs, 'existsSync');

    expect(resolveGitBin({ PATH: '.;\\tmp\\bin', PATHEXT: '.exe' })).toBe('git');
    expect(statSync).not.toHaveBeenCalled();
    expect(existsSync).not.toHaveBeenCalled();
  });
});

describe('getGitExecutable', () => {
  it('uses plain git for SSH and the resolved executable locally', () => {
    expect(getGitExecutable('ssh-connection')).toBe('git');
    expect(getGitExecutable()).toBe(GIT_EXECUTABLE);
  });
});

describe('runLocalCommand', () => {
  it('runs commands without a Windows console window', async () => {
    execFileMock.mockImplementation((_file, _args, _options, callback) =>
      callback(null, { stdout: 'token\n', stderr: '' })
    );

    await expect(runLocalCommand('gh', ['auth', 'token'], { timeout: 5_000 })).resolves.toEqual({
      stdout: 'token\n',
      stderr: '',
    });
    expect(execFileMock).toHaveBeenCalledWith(
      'gh',
      ['auth', 'token'],
      expect.objectContaining({ timeout: 5_000, windowsHide: true }),
      expect.any(Function)
    );
  });
});
