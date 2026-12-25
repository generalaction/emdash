import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@emdash/core/workspace-server';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import type { SshClientProxy } from '@core/primitives/ssh/api/node/ssh-client-proxy';
import { RemoteHostProbe } from './host-probe';
import { CONTROL_READ_FRAME } from './installer';
import { createNoisyShellRemote } from './testing/noisy-shell-remote';

type Exec = SshClientProxy['exec'];
const framed = (output: string, status = '0') => ({
  stdout: `banner\n${CONTROL_READ_FRAME} begin\n${output}\n${CONTROL_READ_FRAME} end ${status}\n`,
  stderr: '',
  exitCode: 0,
});
const proxyOf = (exec: ReturnType<typeof vi.fn<Exec>>) => ({ exec }) as unknown as SshClientProxy;
const isRead = (command: Parameters<Exec>[0], script: string) =>
  command.command === 'sh' && command.args[1]?.includes(script) === true;

describe('RemoteHostProbe', () => {
  it('classifies POSIX before reading and caching the remote home directory', async () => {
    const exec = vi.fn<Exec>(async (command) =>
      isRead(command, 'uname -s') ? framed('Linux\n') : framed('/home/devuser')
    );
    const ensureProxy = vi.fn(async () => proxyOf(exec));
    const probe = new RemoteHostProbe('ssh-1', { ensureProxy });

    await expect(probe.probe()).resolves.toEqual({ platform: 'posix', home: '/home/devuser' });
    await probe.probe();
    expect(ensureProxy).toHaveBeenCalledWith('ssh-1');
    expect(exec).toHaveBeenCalledTimes(2);

    probe.drop();
    await probe.probe();
    expect(exec).toHaveBeenCalledTimes(4);
  });

  it('classifies standard Windows hosts without running POSIX shell syntax', async () => {
    const exec = vi
      .fn<Exec>()
      // cmd.exe cannot run `sh`, so the framed platform read has no frame.
      .mockResolvedValueOnce({ stdout: '', stderr: "'sh' is not recognized", exitCode: 1 })
      .mockResolvedValueOnce({
        stdout: 'Microsoft Windows [Version 10.0.26100]\n',
        stderr: '',
        exitCode: 0,
      });
    const probe = new RemoteHostProbe('ssh-1', { ensureProxy: vi.fn(async () => proxyOf(exec)) });

    await expect(probe.probe()).resolves.toEqual({ platform: 'win32' });
    expect(exec).toHaveBeenNthCalledWith(
      2,
      { command: 'cmd.exe', args: ['/d', '/s', '/c', 'ver'] },
      expect.objectContaining({ timeoutMs: 10_000 })
    );
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('does not try Windows after the platform probe loses SSH', async () => {
    const lost = new SshConnectionFailure(
      'transport',
      'SSH connection closed while running command'
    );
    const exec = vi.fn<Exec>().mockRejectedValue(lost);
    const probe = new RemoteHostProbe('ssh-1', { ensureProxy: async () => proxyOf(exec) });
    await expect(probe.probe()).rejects.toBe(lost);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('classifies Windows POSIX compatibility shells before reading HOME', async () => {
    const exec = vi.fn<Exec>(async () => framed('MINGW64_NT-10.0\n'));
    const probe = new RemoteHostProbe('ssh-1', { ensureProxy: vi.fn(async () => proxyOf(exec)) });

    await expect(probe.probe()).resolves.toEqual({ platform: 'win32' });
    expect(exec).toHaveBeenCalledOnce();
  });

  it('does not read HOME when the remote platform cannot be classified', async () => {
    const exec = vi
      .fn<Exec>()
      .mockResolvedValueOnce(framed('', '127'))
      .mockResolvedValueOnce({ stdout: '', stderr: 'cmd.exe: not found', exitCode: 127 });
    const probe = new RemoteHostProbe('ssh-1', { ensureProxy: vi.fn(async () => proxyOf(exec)) });

    await expect(probe.probe()).rejects.toThrow('no `uname` command');
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it('keeps the replacement probe cached when a dropped probe fails late', async () => {
    const first = deferred<SshClientProxy>();
    const exec = vi.fn<Exec>(async (command) =>
      isRead(command, 'uname -s') ? framed('Linux') : framed('/home/replacement')
    );
    const ensureProxy = vi
      .fn(async () => proxyOf(exec))
      .mockImplementationOnce(() => first.promise);
    const probe = new RemoteHostProbe('ssh-1', { ensureProxy });
    const stale = probe.probe();
    const rejected = expect(stale).rejects.toThrow('old connection closed');
    probe.drop();
    const replacement = probe.probe();
    await replacement;

    first.reject(new Error('old connection closed'));
    await rejected;

    expect(probe.probe()).toBe(replacement);
    expect(ensureProxy).toHaveBeenCalledTimes(2);
  });

  it('does not let one caller abort a shared probe for another caller', async () => {
    const proxyReady = deferred<SshClientProxy>();
    const exec = vi.fn<Exec>(async (command) =>
      isRead(command, 'uname -s') ? framed('Linux\n') : framed('/home/devuser')
    );
    const probe = new RemoteHostProbe('ssh-1', {
      ensureProxy: vi.fn(() => proxyReady.promise),
    });
    const controller = new AbortController();
    const first = probe.probe(controller.signal);
    const second = probe.probe();
    controller.abort(new Error('caller A cancelled'));
    await expect(first).rejects.toThrow('caller A cancelled');

    proxyReady.resolve(proxyOf(exec));
    await expect(second).resolves.toEqual({ platform: 'posix', home: '/home/devuser' });
  });

  describe.skipIf(process.platform === 'win32')('through a real POSIX shell', () => {
    // A home that needs quoting: a space, both quotes, `$()`, a backtick and `;`.
    it.each([
      ['no output around it', '', ''],
      ['a banner before it', 'welcome-banner\n', ''],
      ['a banner without a newline and output after it', 'welcome-banner', '\nbye\n'],
    ])('reads the platform and home with %s', async (_name, before, after) => {
      const root = await mkdtemp(path.join(tmpdir(), 'emdash-probe-'));
      const home = path.join(root, `h o'm"e$(touch pwned)\`touch pwned2\`;x`);
      try {
        const remote = await createNoisyShellRemote({
          dir: root,
          home,
          before,
          after,
          protocolVersion: PROTOCOL_VERSION,
        });
        const probe = new RemoteHostProbe('ssh-1', {
          ensureProxy: vi.fn(async () => remote.proxy as never),
        });

        await expect(probe.probe()).resolves.toEqual({ platform: 'posix', home });
        // Two reads, one line each and no `!`: csh and tcsh login shells accept them.
        expect(remote.lines).toHaveLength(2);
        for (const line of remote.lines) expect(line).not.toMatch(/[\n\r!]/);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
