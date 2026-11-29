import { log as sharedLog, noopLogger, setRootLogger } from '@emdash/shared/logger';
import {
  connect,
  createController,
  defineContract,
  domPortTransport,
  serve,
} from '@emdash/wire/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loggingDomain, loggingWireContract } from '@core/primitives/logging/api/wire-contract';
import { resetWireConnection, seedWireConnection } from '@core/primitives/wire/browser/connection';
import { seedSliceWire } from '@core/primitives/wire/browser/testing';
import { createRendererLogger, installRendererRootLogger, log } from './logger';

type RendererLogEntry = { level: string; source: string; input: unknown[] };

const handles: Array<{ dispose: () => Promise<void> }> = [];

function seedReceiver(): RendererLogEntry[] {
  const received: RendererLogEntry[] = [];
  handles.push(
    seedSliceWire(loggingDomain, loggingWireContract, {
      writeRendererLog: (entry: RendererLogEntry) => {
        received.push(entry);
      },
    })
  );
  return received;
}

/**
 * Like seedReceiver, but over a real MessageChannel, so every message is structured-cloned as it
 * is between the renderer and the host (the in-memory test transport skips cloning).
 */
function seedClonedReceiver(): RendererLogEntry[] {
  const received: RendererLogEntry[] = [];
  const channel = new MessageChannel();
  const controller = createController(
    defineContract({ [loggingDomain]: loggingWireContract }),
    {
      [loggingDomain]: {
        writeRendererLog: (entry: RendererLogEntry) => {
          // The host serializes the entry for the file log; that must not throw either.
          JSON.stringify(entry);
          received.push(entry);
        },
      },
    },
    { validate: 'full' }
  );
  const stopServing = serve(domPortTransport(channel.port1), controller);
  const connection = connect(domPortTransport(channel.port2));
  resetWireConnection();
  seedWireConnection(async () => connection);
  handles.push({
    async dispose() {
      stopServing();
      channel.port1.close();
      channel.port2.close();
      await controller.dispose?.();
    },
  });
  return received;
}

afterEach(async () => {
  setRootLogger(noopLogger);
  vi.restoreAllMocks();
  await Promise.all(handles.splice(0).map((handle) => handle.dispose()));
  resetWireConnection();
});

describe('logging primitive', () => {
  it('forwards renderer log lines over the seeded slice wire, no renderer host', async () => {
    const received = seedReceiver();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    log.error('boom', { code: 1 });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({
      level: 'error',
      source: 'renderer',
      input: ['boom', { code: 1 }],
    });
  });

  it('routes the shared ambient log to the renderer sink once installed', async () => {
    const received = seedReceiver();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    installRendererRootLogger();
    sharedLog.child({ label: 'terminal' }).warn('wire terminal resyncing', { reason: 'topic-gap' });

    const expected = ['wire terminal resyncing', { label: 'terminal', reason: 'topic-gap' }];
    expect(warn).toHaveBeenCalledWith(...expected);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({ level: 'warn', source: 'renderer', input: expected });
  });

  it('logs a bare message without an empty fields object', async () => {
    const received = seedReceiver();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    installRendererRootLogger();
    sharedLog.warn('plain');

    expect(warn).toHaveBeenCalledWith('plain');
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.input).toEqual(['plain']);
  });

  it('copies its bindings and lets child bindings and call fields override them', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bindings: Record<string, unknown> = { scope: 'a', keep: 1 };

    const logger = createRendererLogger(bindings);
    const child = logger.child({ scope: 'b', label: 'x' });
    bindings.scope = 'mutated';
    logger.warn('parent');
    child.warn('child', { label: 'y' });

    expect(warn.mock.calls).toEqual([
      ['parent', { scope: 'a', keep: 1 }],
      ['child', { scope: 'b', keep: 1, label: 'y' }],
    ]);
  });

  it('drops levels below the renderer level before touching the fields', () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let reads = 0;
    const fields = {
      get costly() {
        reads += 1;
        return 'value';
      },
    };

    const logger = createRendererLogger({ scope: 's' });
    expect(logger.level).toBe('warn');
    logger.debug('hidden', fields);
    logger.info('hidden', fields);
    logger.error('shown', fields);

    expect(debug).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('shown', { scope: 's', costly: 'value' });
    expect(reads).toBe(1);
  });

  it('replaces values the port or the host file log cannot carry instead of dropping the line', async () => {
    const received = seedClonedReceiver();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const circular = new Error('loop');
    circular.cause = circular;
    function onDone() {}

    installRendererRootLogger();
    sharedLog.warn('scope run failed', {
      callback: onDone,
      anonymous: [() => undefined],
      tag: Symbol('tag'),
      size: 10n,
      error: circular,
      ok: 'kept',
    });
    log.warn('loose', () => undefined, 1n);

    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[0]?.input).toEqual([
      'scope run failed',
      {
        callback: '[Function: onDone]',
        anonymous: ['[Function]'],
        tag: '[Symbol(tag)]',
        size: '10n',
        error: expect.objectContaining({ name: 'Error', message: 'loop', cause: '[Circular]' }),
        ok: 'kept',
      },
    ]);
    expect(received[1]?.input).toEqual(['loose', '[Function]', '1n']);
  });

  it('logs a placeholder for a value whose preparation throws', async () => {
    const received = seedReceiver();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hostile = {
      get boom(): never {
        throw new Error('getter');
      },
    };

    log.warn('hostile', hostile);

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.input).toEqual(['hostile', '[Unserializable]']);
  });

  it('writes to the console only before the wire is seeded, then forwards once seeded', async () => {
    resetWireConnection();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    installRendererRootLogger();

    expect(() => sharedLog.warn('before seeding')).not.toThrow();
    expect(warn).toHaveBeenCalledWith('before seeding');

    const received = seedReceiver();
    sharedLog.warn('after seeding');

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.input).toEqual(['after seeding']);
  });
});
