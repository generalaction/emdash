import http from 'node:http';
import { noopLogger } from '@emdash/shared/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TuiHookServer } from './hook-server';

describe('TuiHookServer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('settles a pending start when stopped before listening', async () => {
    const server = new TuiHookServer(async () => {}, noopLogger);
    try {
      const starting = server.ensureStarted();

      server.stop();
      const restarted = server.ensureStarted();

      await expect(starting).rejects.toThrow('Hook server stopped');
      await expect(restarted).resolves.toMatchObject({ port: expect.any(Number) });
    } finally {
      server.stop();
    }
  });

  it('keeps the listening server after a post-listen error', async () => {
    const server = new TuiHookServer(async () => {}, noopLogger);
    const handle = await server.ensureStarted();
    // Reach the private http.Server to simulate repeated accept failures (e.g. EMFILE).
    const httpServer = (server as unknown as { server: http.Server }).server;
    try {
      httpServer.emit('error', new Error('accept EMFILE'));
      expect(await server.ensureStarted()).toEqual(handle);
    } finally {
      server.stop();
      httpServer.close();
    }
  });

  it('decodes a multi-byte character split across request chunks', async () => {
    let received = '';
    const server = new TuiHookServer(async ({ body }) => {
      received = body;
    }, noopLogger);
    const handle = await server.ensureStarted();
    try {
      await new Promise<void>((resolve, reject) => {
        const request = http.request({
          method: 'POST',
          port: handle.port,
          path: '/hook',
          headers: {
            'x-emdash-token': handle.token,
            'x-emdash-pty-id': 'pty-1',
            'x-emdash-event-type': 'output',
          },
        });
        request.on('error', reject);
        request.on('response', (response) => {
          response.resume();
          response.on('end', resolve);
        });
        const body = Buffer.from(JSON.stringify({ text: '😀' }));
        const emojiOffset = body.indexOf(Buffer.from('😀'));
        request.write(body.subarray(0, emojiOffset + 1));
        request.write(body.subarray(emojiOffset + 1));
        request.end();
      });
      expect(received).toBe(JSON.stringify({ text: '😀' }));
    } finally {
      server.stop();
    }
  });

  it('starts afresh when asked again before a failed start settles', async () => {
    const server = new TuiHookServer(async () => {}, noopLogger);
    let restarted: ReturnType<TuiHookServer['ensureStarted']> | undefined;
    // Fail the first bind the way Node reports one (an `error` on the next tick), then ask for a
    // server again from a tick queued right behind that error, before promise callbacks run.
    vi.spyOn(http.Server.prototype, 'listen').mockImplementationOnce(function (this: http.Server) {
      process.nextTick(() => {
        this.emit('error', new Error('listen EADDRINUSE'));
        process.nextTick(() => {
          restarted = server.ensureStarted();
        });
      });
      return this;
    });
    try {
      await expect(server.ensureStarted()).rejects.toThrow('listen EADDRINUSE');
      expect(restarted).toBeDefined();
      await expect(restarted).resolves.toMatchObject({ port: expect.any(Number) });
    } finally {
      server.stop();
    }
  });
});
