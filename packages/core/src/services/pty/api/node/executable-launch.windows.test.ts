import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  planExecutableLaunch,
  toChildProcessLaunch,
} from '#primitives/exec/node/executable-launch';
import { resolveLocalPtySpawn } from '#services/pty/api';

const scratch = process.platform === 'win32' ? mkdtempSync(join(tmpdir(), 'emdash-cmd-')) : '';
const VECTORS = [
  ['a"b', 'c d&echo x>FILE&rem '],
  ['C:\\My Files\\%x', 'next'],
  ['a&b', '(x)', '100%', '%PATH%', '!v!', 'a"b&calc', 'C:\\a b\\'],
] satisfies string[][];
afterAll(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'win32')('Windows cmd argv round trips', () => {
  function writeFixture(name: string, body: string): string {
    const file = join(scratch, name);
    writeFileSync(file, body, 'utf8');
    return file;
  }

  function run(command: string, args: string[]): string[] {
    const plan = planExecutableLaunch({
      platform: 'win32',
      command,
      args,
      cwd: scratch,
      env: process.env,
      fileExists: (candidate) => candidate.toLowerCase() === command.toLowerCase(),
    });
    const launch = toChildProcessLaunch(plan.invocation);
    const result = spawnSync(launch.executable, launch.args, {
      cwd: scratch,
      env: process.env,
      encoding: 'utf8',
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout) as string[];
  }

  it.each([...VECTORS, ['plain', 'next']])(
    'forwards argv through a .cmd shim',
    (...args: string[]) => {
      const output = writeFixture(
        'print.js',
        'process.stdout.write(JSON.stringify(process.argv.slice(2)))'
      );
      const node = process.execPath;
      const shim = writeFixture(
        'forward.cmd',
        `@echo off\r\n"${node}" "%~dp0${output.slice(scratch.length + 1)}" %*\r\n`
      );
      for (const vector of VECTORS) expect(run(shim, vector)).toEqual(vector);
      expect(run(shim, args)).toEqual(args);
    }
  );

  it.each(['forward.bat', 'npm.cmd'])('forwards argv through a %s shim', (name) => {
    const output = writeFixture(
      'print-shim.js',
      'process.stdout.write(JSON.stringify(process.argv.slice(2)))'
    );
    const node = process.execPath;
    const shim = writeFixture(
      name,
      `@echo off\r\n"${node}" "%~dp0${output.slice(scratch.length + 1)}" %*\r\n`
    );
    for (const vector of VECTORS) expect(run(shim, vector)).toEqual(vector);
  });

  it('forwards argv through two nested .cmd shims', () => {
    const output = writeFixture(
      'print.js',
      'process.stdout.write(JSON.stringify(process.argv.slice(2)))'
    );
    const node = process.execPath;
    writeFixture(
      'second.cmd',
      `@echo off\r\n"${node}" "%~dp0${output.slice(scratch.length + 1)}" %*\r\n`
    );
    const first = writeFixture('first.cmd', '@echo off\r\ncall "%~dp0second.cmd" %*\r\n');
    for (const vector of VECTORS) expect(run(first, vector)).toEqual(vector);
  });

  it('forwards argv to an .exe through cmd shell setup', () => {
    const output = writeFixture(
      'print-shell.js',
      'process.stdout.write(JSON.stringify(process.argv.slice(2)))'
    );
    for (const args of VECTORS) {
      const resolved = resolveLocalPtySpawn({
        platform: 'win32',
        env: { ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe' },
        intent: {
          kind: 'run-command',
          cwd: scratch,
          command: { kind: 'argv', command: process.execPath, args: [output, ...args] },
          shellSetup: 'set EMDASH_SETUP=ready',
          shellProfile: {
            id: 'cmd',
            resolvedShellId: 'cmd',
            resolvedFromSystem: true,
            executable: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
            family: 'windows-cmd',
            interactiveArgs: [],
            commandArgs: ['/d', '/s', '/c'],
          },
        },
      });
      const launch = toChildProcessLaunch(resolved.invocation);
      const result = spawnSync(launch.executable, launch.args, {
        cwd: scratch,
        env: process.env,
        encoding: 'utf8',
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(args);
    }
  });
});
