import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isDaemonForSocket } from './process-identity';

const root = join(homedir(), '.emdash/workspace-server');
const old = `${root}/versions/0.1.23`;
const socket = '/tmp/daemon test.sock';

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
    ['/bin/sh', '-c', `${old}/node ${old}/dist/index.mjs serve --socket ${socket}`],
    [process.execPath, '/some-app/dist/index.mjs', 'serve', '--socket', socket],
    [`${old}/node`, `${old}/dist/index.mjs`, 'stop', '--socket', socket],
    [`${old}/node`, `${old}/dist/index.mjs`, 'serve', '--stdio'],
    [`${old}/node`, `${old}/dist/index.mjs`, 'serve', '--socket', `${socket}.other`],
  ])('rejects nonmatching argv %j', async (...args) => {
    expect(await check(args)).toEqual({ success: true, data: false });
  });

  it('preserves the pid when a foreground server could be using an environment-selected socket', async () => {
    expect(
      await check([`${old}/node`, `${old}/dist/index.mjs`, 'serve', '--socket'])
    ).toMatchObject({ success: false, error: { type: 'identity' } });
  });
});
