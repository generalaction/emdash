import type * as ChildProcessModule from 'node:child_process';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createBoundExec, ExecError } from './index';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcessModule>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

// Shaped like a GitHub token without being one.
const GITHUB_TOKEN = `ghp_${'a'.repeat(36)}`;

describe('BoundExec', () => {
  it.skipIf(process.platform === 'win32')(
    'rejects when a child is killed by an external signal',
    async () => {
      const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-signal-'));

      await expect(
        createBoundExec({ file: process.execPath, cwd }).exec([
          '-e',
          "process.kill(process.pid, 'SIGKILL')",
        ])
      ).rejects.toMatchObject({
        name: 'ExecError',
        exitCode: null,
        message: expect.stringContaining('killed by SIGKILL'),
      });
    }
  );

  it('runs a configured executable from a fixed cwd', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-'));
    const result = await createBoundExec({ file: process.execPath, cwd }).exec([
      '-e',
      'console.log(process.cwd())',
    ]);

    await expect(realpath(result.stdout.trim())).resolves.toBe(await realpath(cwd));
    expect(result.stderr).toBe('');
  });

  it('streams stdout and lets the consumer stop early', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-stream-'));
    const chunks: string[] = [];

    await createBoundExec({ file: process.execPath, cwd }).execStreaming(
      ['-e', "console.log('one'); console.log('two');"],
      (chunk) => {
        chunks.push(chunk);
        return false;
      }
    );

    expect(chunks.join('')).toContain('one');
  });

  it('opens a piped child with the bound cwd and environment', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-spawn-'));
    const child = await createBoundExec({
      file: process.execPath,
      cwd,
      env: { ...process.env, EMDASH_EXEC_TEST: 'configured' },
    }).spawn([
      '-e',
      [
        "process.stdin.setEncoding('utf8');",
        "let input = '';",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => console.log(JSON.stringify({ cwd: process.cwd(), env: process.env.EMDASH_EXEC_TEST, input })));",
      ].join(' '),
    ]);
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stdin.end('payload');

    const [exitCode] = await once(child, 'close');
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      cwd: await realpath(cwd),
      env: 'configured',
      input: 'payload',
    });
  });

  it('throws ExecError with serializable process details on non-zero exit', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-error-'));
    await expect(
      createBoundExec({ file: 'git', cwd }).exec(['rev-parse', '--not-a-real-flag'])
    ).rejects.toMatchObject({
      exitCode: 128,
      file: 'git',
      args: ['rev-parse', '--not-a-real-flag'],
      message: expect.stringMatching(
        /^git rev-parse --not-a-real-flag failed \(exit 128\): fatal: not a git repository/
      ),
    });
  });

  it("keeps the tail of a long diagnostic in the error's message", () => {
    const stderr = `${'hint: noise\n'.repeat(500)}fatal: the decisive line`;
    const error = new ExecError('git', ['status'], 128, '', stderr);

    expect(error.message).toMatch(/^git status failed \(exit 128\): …/);
    expect(error.message).toMatch(/fatal: the decisive line$/);
    expect(error.message.length).toBeLessThan(2_100);
    expect(error.stderr).toBe(stderr);
  });

  it('redacts secrets from the message and keeps the raw output', () => {
    const url = `https://ci:${GITHUB_TOKEN}@github.com/acme/app.git`;
    const stderr = `fatal: unable to access '${url}/': The requested URL returned error: 403`;
    const error = new ExecError('git', ['clone', url, 'app'], 128, '', stderr);

    expect(error.message).toBe(
      'git clone https://[REDACTED_CREDENTIALS]@github.com/acme/app.git app failed (exit 128): ' +
        "fatal: unable to access 'https://[REDACTED_CREDENTIALS]@github.com/acme/app.git/': " +
        'The requested URL returned error: 403'
    );
    expect(error.stack).not.toContain(GITHUB_TOKEN);
    expect(error.stderr).toBe(stderr);
  });

  it('redacts a secret that straddles the truncation boundary', () => {
    // The last 2000 characters start inside the token.
    const stderr = `remote: ${GITHUB_TOKEN}\n${'hint: noise\n'.repeat(165)}fatal: done`;
    const error = new ExecError('git', ['push'], 128, '', stderr);

    expect(error.message).toMatch(/fatal: done$/);
    expect(error.message).not.toContain('aaaa');
  });

  it('preserves the operating-system error when an executable is missing', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-missing-'));
    const file = path.join(cwd, 'missing-executable');
    try {
      await expect(createBoundExec({ file, cwd }).exec([])).rejects.toMatchObject({
        name: 'ExecError',
        exitCode: null,
        cause: { code: 'ENOENT', path: file },
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('uses the configured executable path', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-bin-'));
    const executable = path.join(dir, 'tool.sh');
    const logPath = path.join(dir, 'calls.log');
    await writeFile(
      executable,
      ['#!/bin/sh', `printf '%s\\n' "$1" >> ${JSON.stringify(logPath)}`, 'exit 7', ''].join('\n'),
      'utf8'
    );
    await chmod(executable, 0o755);

    await expect(
      createBoundExec({ file: executable, cwd: dir }).exec(['hello'])
    ).rejects.toBeInstanceOf(ExecError);
    await expect(readFile(logPath, 'utf8')).resolves.toBe('hello\n');
  });

  it('uses the Windows launch planner for a bound cmd shim', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'emdash-bound-windows-'));
    const cmdWrapper = path.join(dir, 'cmd-wrapper');
    const provider = path.join(dir, 'provider.cmd');
    await writeFile(cmdWrapper, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n', 'utf8');
    await chmod(cmdWrapper, 0o755);

    const result = await createBoundExec({
      file: provider,
      cwd: dir,
      env: { ComSpec: cmdWrapper, PATH: dir, PATHEXT: '.CMD' },
      platform: 'win32',
      fileExists: (candidate) => candidate === provider,
    }).exec(['hello world']);

    expect(result.stdout).toContain('/d /s /c');
    expect(result.stdout).toContain('provider.cmd');
    expect(result.stdout).toContain('hello world');
    expect(vi.mocked(spawn)).toHaveBeenLastCalledWith(
      cmdWrapper,
      [expect.stringContaining('/d /s /c')],
      expect.objectContaining({ windowsHide: true, windowsVerbatimArguments: true })
    );
  });

  it('spawns every child without a Windows console window', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-hidden-'));
    const exec = createBoundExec({ file: process.execPath, cwd });
    vi.mocked(spawn).mockClear();

    await exec.exec(['-e', '']);
    await exec.execBuffer(['-e', '']);
    await exec.execStreaming(['-e', ''], () => true);
    const child = await exec.spawn(['-e', '']);
    child.stdin.end();
    await once(child, 'close');

    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(4);
    for (const call of vi.mocked(spawn).mock.calls) {
      expect(call[2]).toMatchObject({ windowsHide: true });
    }
  });

  it('rejects timed-out processes with an ExecError', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-timeout-'));

    await expect(
      createBoundExec({ file: process.execPath, cwd }).exec(
        ['-e', 'setTimeout(() => {}, 10_000);'],
        { timeoutMs: 50 }
      )
    ).rejects.toMatchObject({
      file: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10_000);'],
      stderr: 'Timed out after 50ms',
    });
  });

  it('escalates timed-out processes that ignore SIGTERM', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-timeout-kill-'));
    const pidPath = path.join(cwd, 'child.pid');

    await expect(
      createBoundExec({ file: process.execPath, cwd }).exec(
        [
          '-e',
          [
            "const fs = require('node:fs');",
            `fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
            "process.on('SIGTERM', () => {});",
            'setInterval(() => {}, 10_000);',
          ].join(' '),
        ],
        { timeoutMs: 250 }
      )
    ).rejects.toBeInstanceOf(ExecError);

    const pid = Number.parseInt(await readFile(pidPath, 'utf8'), 10);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('awaits process-group termination when cancelled', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-cancel-'));
    const pidPath = path.join(cwd, 'child.pid');
    const controller = new AbortController();
    const execution = createBoundExec({ file: process.execPath, cwd }).exec(
      [
        '-e',
        [
          "const { spawn } = require('node:child_process');",
          "const fs = require('node:fs');",
          `const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000)"], { stdio: 'ignore' });`,
          `fs.writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));`,
          'setInterval(() => {}, 10_000);',
        ].join(' '),
      ],
      { signal: controller.signal }
    );
    const pid = Number.parseInt(await waitForFile(pidPath), 10);

    controller.abort();

    await expect(execution).rejects.toMatchObject({ name: 'AbortError' });
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('cleans up descendants after exceeding maxBuffer', async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'emdash-shared-exec-buffer-tree-'));
    const pidPath = path.join(cwd, 'child.pid');
    const execution = createBoundExec({ file: process.execPath, cwd }).exec(
      [
        '-e',
        [
          "const { spawn } = require('node:child_process');",
          "const fs = require('node:fs');",
          `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });`,
          `fs.writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));`,
          "process.stdout.write('x'.repeat(4096));",
          'setInterval(() => {}, 10_000);',
        ].join(' '),
      ],
      { maxBuffer: 128 }
    );
    const [pidText] = await Promise.all([
      waitForFile(pidPath),
      expect(execution).rejects.toMatchObject({ stderr: 'stdout exceeded maxBuffer' }),
    ]);
    const pid = Number.parseInt(pidText, 10);

    expect(isProcessAlive(pid)).toBe(false);
  });
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(filePath: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      return await readFile(filePath, 'utf8');
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}
