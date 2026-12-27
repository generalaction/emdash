import { execFile, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { buildTmuxShellLine } from './tmux-commands';

const exec = promisify(execFile);
const hasTmux = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;

describe.skipIf(!hasTmux)('tmux worktree cwd lifetime', () => {
  it('keeps the server outside a deleted worktree and creates later panes in the requested path', async () => {
    const fixture = await createFixture();
    try {
      const first = join(fixture.root, 'café first worktree');
      const second = join(fixture.root, 'second worktree with spaces');
      await mkdir(first);
      await mkdir(second);

      await fixture.launch('first', first, first, 'sleep', ['60']);
      const serverCwd = await fixture.serverCwd();
      if (process.platform === 'linux') expect(serverCwd).toBe('/');
      expect(serverCwd).not.toBe(first);

      // Keep the shared server alive from a valid worktree while the first worktree disappears.
      await fixture.tmux(['new-session', '-d', '-s', 'keeper', '-c', second, 'sleep', '60']);
      await rm(first, { recursive: true, force: true });

      const output = join(second, 'emdash-output.txt');
      const stderr = join(second, 'emdash-stderr.txt');
      await fixture.launch('second', second, second, '/bin/sh', [
        '-c',
        `pwd > ${quoteForShell(output)} 2> ${quoteForShell(stderr)}; sleep 60`,
      ]);
      await waitForFile(output);
      expect((await readFile(output, 'utf8')).trim()).toBe(second);
      expect(await readFile(stderr, 'utf8')).toBe('');

      const splitOutput = join(second, 'split-output.txt');
      const windowOutput = join(second, 'window-output.txt');
      const defaultSplitOutput = join(second, 'default-split-output.txt');
      const defaultWindowOutput = join(second, 'default-window-output.txt');
      await fixture.tmux(
        [
          'split-window',
          '-d',
          '-t',
          '=keeper:0',
          '-c',
          second,
          '/bin/sh',
          '-c',
          `pwd > ${quoteForShell(splitOutput)} 2>&1; sleep 60`,
        ],
        second
      );
      await fixture.tmux(
        [
          'new-window',
          '-d',
          '-t',
          '=keeper:',
          '-c',
          second,
          '/bin/sh',
          '-c',
          `pwd > ${quoteForShell(windowOutput)} 2>&1; sleep 60`,
        ],
        second
      );
      await fixture.tmux(
        [
          'split-window',
          '-d',
          '-t',
          '=keeper:0',
          '/bin/sh',
          '-c',
          `pwd > ${quoteForShell(defaultSplitOutput)} 2>&1; sleep 60`,
        ],
        second
      );
      await fixture.tmux(
        [
          'new-window',
          '-d',
          '-t',
          '=keeper:',
          '/bin/sh',
          '-c',
          `pwd > ${quoteForShell(defaultWindowOutput)} 2>&1; sleep 60`,
        ],
        second
      );
      await waitForFile(splitOutput);
      await waitForFile(windowOutput);
      await waitForFile(defaultSplitOutput);
      await waitForFile(defaultWindowOutput);
      expect((await readFile(splitOutput, 'utf8')).trim()).toBe(second);
      expect((await readFile(windowOutput, 'utf8')).trim()).toBe(second);
      expect((await readFile(defaultSplitOutput, 'utf8')).trim()).toBe(second);
      expect((await readFile(defaultWindowOutput, 'utf8')).trim()).toBe(second);
    } finally {
      await fixture.dispose();
    }
  }, 20_000);

  it('recovers a valid requested cwd when an older server was started in a deleted directory', async () => {
    const fixture = await createFixture();
    try {
      const deleted = join(fixture.root, 'old café worktree');
      const requested = join(fixture.root, 'requested worktree');
      await mkdir(deleted);
      await mkdir(requested);
      await fixture.tmux(
        ['-f', '/dev/null', 'new-session', '-d', '-s', 'old', '-c', deleted, 'sleep', '60'],
        deleted
      );
      await rm(deleted, { recursive: true, force: true });

      const output = join(requested, 'recovered-output.txt');
      const stderr = join(requested, 'recovered-stderr.txt');
      await fixture.launch('recovered', requested, requested, '/bin/sh', [
        '-c',
        `pwd > ${quoteForShell(output)} 2> ${quoteForShell(stderr)}; sleep 60`,
      ]);
      await waitForFile(output);
      expect((await readFile(output, 'utf8')).trim()).toBe(requested);
      expect(await readFile(stderr, 'utf8')).toBe('');
    } finally {
      await fixture.dispose();
    }
  }, 20_000);

  it('preserves omitted and relative cwd values while keeping the server at a stable cwd', async () => {
    const fixture = await createFixture();
    try {
      const caller = join(fixture.root, 'caller directory');
      const relative = join(caller, 'relative directory');
      await mkdir(relative, { recursive: true });

      const omittedOutput = join(caller, 'omitted-output.txt');
      await fixture.launch('omitted', undefined, caller, '/bin/sh', [
        '-c',
        `pwd > ${quoteForShell(omittedOutput)}; env | grep '^EMDASH_TMUX_' > ${quoteForShell(`${caller}/omitted-env.txt`)} || true; sleep 60`,
      ]);
      await waitForFile(omittedOutput);
      expect((await readFile(omittedOutput, 'utf8')).trim()).toBe(caller);
      if (process.platform === 'linux') expect(await fixture.serverCwd()).toBe('/');
      expect(await readFile(join(caller, 'omitted-env.txt'), 'utf8')).toBe('');

      const relativeOutput = join(relative, 'relative-output.txt');
      await fixture.launch('relative', 'relative directory', caller, '/bin/sh', [
        '-c',
        `pwd > ${quoteForShell(relativeOutput)}; sleep 60`,
      ]);
      await waitForFile(relativeOutput);
      expect((await readFile(relativeOutput, 'utf8')).trim()).toBe(relative);
    } finally {
      await fixture.dispose();
    }
  }, 20_000);
});

function quoteForShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await access(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function createFixture() {
  const root = await realpath(await mkdtemp('/tmp/emdash-tmux-cwd-'));
  const socketDir = join(root, 'socket');
  await mkdir(socketDir);
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== 'TMUX'
      )
    ),
    TMUX_TMPDIR: socketDir,
    LANG: 'C.UTF-8',
  };
  const tmux = (args: string[], cwd?: string) => exec('tmux', args, { cwd, env, timeout: 5_000 });
  return {
    root,
    tmux,
    async launch(
      name: string,
      cwd: string | undefined,
      processCwd: string,
      command: string,
      args: string[]
    ) {
      const launch = buildTmuxShellLine(name, { command, args }, env, undefined, cwd);
      await exec('/bin/sh', ['-c', launch.shellLine], {
        cwd: processCwd,
        env: launch.env,
        timeout: 5_000,
      }).catch((error: unknown) => {
        const stderr = error && typeof error === 'object' && 'stderr' in error ? error.stderr : '';
        expect(String(stderr)).not.toMatch(/getcwd|cannot access parent directories/i);
      });
    },
    async serverCwd() {
      const { stdout } = await tmux(['display-message', '-p', '#{pid}']);
      const pid = stdout.trim();
      if (process.platform !== 'linux' || !/^\d+$/.test(pid)) return '';
      return (await exec('readlink', [`/proc/${pid}/cwd`])).stdout.trim();
    },
    async dispose() {
      await tmux(['kill-server']).catch(() => {});
      await rm(root, { recursive: true, force: true });
    },
  };
}
