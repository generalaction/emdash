import { log as sharedLog, noopLogger, setRootLogger } from '@emdash/shared/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loggingDomain, loggingWireContract } from '@core/primitives/logging/api/wire-contract';
import { seedSliceWire } from '@core/primitives/wire/browser/testing';
import { installRendererRootLogger, log } from './logger';

type RendererLogEntry = { level: string; source: string; input: unknown[] };

afterEach(() => {
  setRootLogger(noopLogger);
  vi.restoreAllMocks();
});

describe('logging primitive', () => {
  it('forwards renderer log lines over the seeded slice wire, no renderer host', async () => {
    const received: RendererLogEntry[] = [];
    const handle = seedSliceWire(loggingDomain, loggingWireContract, {
      writeRendererLog: (entry: RendererLogEntry) => {
        received.push(entry);
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    log.error('boom', { code: 1 });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({
      level: 'error',
      source: 'renderer',
      input: ['boom', { code: 1 }],
    });

    await handle.dispose();
  });

  it('routes the shared ambient log to the renderer sink once installed', async () => {
    const received: RendererLogEntry[] = [];
    const handle = seedSliceWire(loggingDomain, loggingWireContract, {
      writeRendererLog: (entry: RendererLogEntry) => {
        received.push(entry);
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    installRendererRootLogger();
    sharedLog.child({ label: 'terminal' }).warn('wire terminal resyncing', { reason: 'topic-gap' });

    const expected = ['wire terminal resyncing', { label: 'terminal', reason: 'topic-gap' }];
    expect(warn).toHaveBeenCalledWith(...expected);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({ level: 'warn', source: 'renderer', input: expected });

    await handle.dispose();
  });
});
