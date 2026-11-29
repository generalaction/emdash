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

  it('keeps handling errors emitted after the server is listening', async () => {
    const server = new TuiHookServer(async () => {}, noopLogger);
    await server.ensureStarted();
    // Reach the private http.Server to simulate repeated accept failures (e.g. EMFILE).
    const httpServer = (server as unknown as { server: http.Server }).server;
    try {
      expect(() => {
        httpServer.emit('error', new Error('accept EMFILE'));
        httpServer.emit('error', new Error('accept EMFILE'));
      }).not.toThrow();
    } finally {
      server.stop();
      httpServer.close();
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
