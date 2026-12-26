import { err, ok } from '@emdash/shared';
import { describe, expect, it } from 'vitest';
import { captureDevPerfTrace, type TraceCaptureOutcome } from './capture-trace';
import { configureDevPerfClient, type DevPerfRpcClient } from './client';

function configureCaptureTrace(captureTrace: DevPerfRpcClient['captureTrace']): void {
  configureDevPerfClient(async () => ({ captureTrace }) as unknown as DevPerfRpcClient);
}

describe('captureDevPerfTrace', () => {
  it('returns the trace path on success', async () => {
    configureCaptureTrace(async () => ok({ path: '/tmp/trace.json' }));

    const outcome = await captureDevPerfTrace();

    expect(outcome).toEqual({ ok: true, path: '/tmp/trace.json' } satisfies TraceCaptureOutcome);
  });

  it('maps the expected in-progress failure to a user-presentable message', async () => {
    configureCaptureTrace(async () => err({ type: 'trace_in_progress' as const }));

    const outcome = await captureDevPerfTrace();

    expect(outcome).toEqual({ ok: false, message: 'A trace capture is already in progress' });
  });

  it('normalizes transport-level throws into a failure outcome', async () => {
    configureCaptureTrace(async () => {
      throw new Error('wire disconnected');
    });

    const outcome = await captureDevPerfTrace();

    expect(outcome).toEqual({ ok: false, message: 'wire disconnected' });
  });
});
