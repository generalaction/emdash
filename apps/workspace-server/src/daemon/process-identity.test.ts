import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isDaemonForSocket } from './process-identity';

const root = join(homedir(), '.emdash/workspace-server');
const old = `${root}/versions/0.1.23`;
const socket = '/tmp/daemon test.sock';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<{ readFileSync: typeof readFileSync }>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

it.skipIf(process.platform !== 'linux').each(['EACCES', 'EPERM', 'EIO'])(
  'does not mistake a %s cmdline read for a gone process',
  async (code) => {
    vi.mocked(readFileSync).mockImplementationOnce(() => {
      throw Object.assign(new Error(code), { code });
    });
    expect(await isDaemonForSocket(process.pid, socket)).toMatchObject({
      success: false,
      error: { type: 'identity', message: expect.stringContaining(`pid ${process.pid}`) },
    });
  }
);

describe.each(['\0', ' '] as const)('daemon identity (separator %j)', (separator) => {
  const check = (args: string[]) =>
    isDaemonForSocket(42, socket, async () => ({ text: args.join(separator), separator }));

  it.each([
    ['installed', `${old}/node`, `${old}/dist/index.mjs`],
    ['updated current link', `${old}/node`, `${root}/current/dist/index.mjs`],
    ['earlier release', `${root}/versions/0.1.9/node`, `${root}/current/dist/index.mjs`],
  ])('recognizes %s without resolving current', async (_name, node, script) => {
    expect(await check([node, script, 'serve', '--socket', socket])).toEqual({
      success: true,
      data: true,
    });
  });

  it('recognizes start from a checkout or relocated archive by its own entrypoint', async () => {
    const saved = process.argv[1];
    try {
      for (const script of ['/src/apps/workspace-server/src/index.ts', '/a build/dist/index.mjs']) {
        process.argv[1] = script;
        expect(await check([process.execPath, script, 'serve', '--socket', socket])).toEqual({
          success: true,
          data: true,
        });
      }
    } finally {
      process.argv[1] = saved!;
    }
  });

  it.each([
    ['ollama', 'serve'],
    ['pnpm', 'run', 'serve'],
    ['hugo', 'serve'],
    ['node', 'other.js', 'serve', '--socket', `${socket}.other`],
    ['node', 'other.js', '--socket', socket],
    ['node', 'other.js', 'serve', '--socket'],
    [process.execPath, '--unknown-flag', process.argv[1]!, 'serve', '--socket', `${socket}.other`],
    [`${old}/node`, `${old}/dist/index.mjs`, 'stop', '--socket', socket],
    [`${old}/node`, `${old}/dist/index.mjs`, 'serve', '--stdio'],
    [`${old}/node`, `${old}/dist/index.mjs`, 'serve', '--socket', `${socket}.other`],
  ])('rejects nonmatching argv %j', async (...args) => {
    expect(await check(args)).toEqual({ success: true, data: false });
  });

  it.each([
    ['node', 'other.js'],
    ['/unexpected/node', `${old}/dist/index.mjs`],
    [process.execPath, '/some-app/dist/index.mjs'],
    [process.execPath, '/some-app/runner.mjs', process.argv[1]!],
    [process.execPath, '--eval', 'doSomething()', process.argv[1]!],
    [process.execPath, '--eval=doSomething()', process.argv[1]!],
    [process.execPath, '--unknown-flag', process.argv[1]!],
    [process.execPath, '--require', process.argv[1]!], // the entrypoint is an option value
  ])('leaves a plausible serve with unverified launcher %j alone', async (...launcher) => {
    expect(await check([...launcher, 'serve', '--socket', socket])).toMatchObject({
      success: false,
      error: { type: 'identity' },
    });
  });

  it('does not trust a shell command string as daemon argv', async () => {
    // procfs delimits the socket value; ps cannot separate a trailing argument from its path.
    expect(await check(['wrapper', 'serve', '--socket', socket, '--extra'])).toMatchObject(
      separator === ' '
        ? { success: true, data: false }
        : { success: false, error: { type: 'identity' } }
    );
    const result = await check([
      '/bin/sh',
      '-c',
      `${old}/node ${old}/dist/index.mjs serve --socket ${socket}`,
    ]);
    // procfs shows a shell string; flattened ps output only shows an ambiguous serve suffix.
    expect(result).toMatchObject(
      separator === '\0' ? { success: true, data: false } : { success: false }
    );
  });

  it('recognizes a deleted version by its physical entrypoint under a symlinked HOME', async () => {
    const physicalRoot = '/physical-home/.emdash/workspace-server';
    const version = `${physicalRoot}/versions/0.1.23`;
    const args = [`${version}/node`, `${version}/dist/index.mjs`, 'serve', '--socket', socket];
    expect(
      await isDaemonForSocket(
        42,
        socket,
        async () => ({ text: args.join(separator), separator }),
        500,
        (path) => {
          if (path === root) return physicalRoot;
          throw Object.assign(new Error('removed'), { code: 'ENOENT' });
        }
      )
    ).toEqual({ success: true, data: true });
  });

  it('checks the observed 0.1.23 and tsx launches, resolving relative scripts only with a cwd', async () => {
    const install = '/tmp/emdash-0123-nVxuGY/.emdash/workspace-server';
    const checkout = '/tmp/pr-3731-pass2';
    const tsx = `${checkout}/node_modules/tsx/dist`;
    const node = `${checkout}/node_modules/node/bin/node`;
    const cwd = `${checkout}/apps/workspace-server`;
    const checkLive = (args: string[]) =>
      isDaemonForSocket(
        42,
        args.at(-1)!,
        async () => ({
          text: args.join(separator),
          separator,
          cwd: separator === '\0' ? () => cwd : undefined,
        }),
        500,
        (path) => (path === node ? process.execPath : path.replace(install, root))
      );
    const saved = process.argv[1];
    try {
      process.argv[1] = `${cwd}/src/index.ts`;
      expect(
        await checkLive([
          `${install}/versions/0.1.23/node`,
          `${install}/current/dist/index.mjs`,
          'serve',
          '--socket',
          `${install}/run/workspace.sock`,
        ])
      ).toEqual({ success: true, data: true });
      expect(
        await checkLive([
          node,
          '--require',
          `${tsx}/preflight.cjs`,
          '--import',
          `file://${tsx}/loader.mjs`,
          'src/index.ts',
          'serve',
          '--socket',
          '/tmp/adv3-3731-FrzarC/tsx-serve.sock',
        ])
      ).toMatchObject(
        separator === '\0'
          ? { success: true, data: true }
          : { success: false, error: { type: 'identity' } }
      );
    } finally {
      process.argv[1] = saved!;
    }
  });

  it('resolves both spellings of a relocated launcher, script and socket', async () => {
    const args = [
      '/tmp/a build/node',
      '--enable-source-maps',
      '--inspect=0',
      '/tmp/entry link.mjs',
      'serve',
      '--socket',
      '/tmp/socket-link',
    ];
    const aliases: Record<string, string> = {
      [process.execPath]: '/private/tmp/a build/node',
      [process.argv[1]!]: '/private/tmp/a build/dist/index.mjs',
      '/tmp/a build/node': '/private/tmp/a build/node',
      '/tmp/entry link.mjs': '/private/tmp/a build/dist/index.mjs',
      '/tmp/socket-link': '/private/tmp/ws.sock',
    };
    const inspect = (argv: string[]) =>
      isDaemonForSocket(
        42,
        '/private/tmp/ws.sock',
        async () => ({ text: argv.join(separator), separator }),
        500,
        (path) => aliases[path] ?? path
      );
    expect(await inspect(args)).toEqual({ success: true, data: true });
    expect(await inspect(['wrapper', 'serve', '--socket', '/tmp/socket-link'])).toMatchObject({
      success: false,
      error: { type: 'identity' },
    });
  });

  it('preserves the pid when a foreground server could be using an environment-selected socket', async () => {
    expect(
      await check([`${old}/node`, `${old}/dist/index.mjs`, 'serve', '--socket'])
    ).toMatchObject({ success: false, error: { type: 'identity' } });
  });
});
