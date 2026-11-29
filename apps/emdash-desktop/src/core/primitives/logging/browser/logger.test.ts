import { log as sharedLog, noopLogger, setRootLogger } from '@emdash/shared/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loggingDomain, loggingWireContract } from '@core/primitives/logging/api/wire-contract';
import { resetWireConnection } from '@core/primitives/wire/browser/connection';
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
