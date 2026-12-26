import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (payload: unknown) => void;

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  on: vi.fn(),
}));

const { installAutomationTelemetry } = await import('./automation-telemetry');
installAutomationTelemetry({ capture: mocks.capture } as never, { on: mocks.on } as never);

function handler(event: string): Handler {
  const found = mocks.on.mock.calls.find(([name]) => name === event)?.[1] as Handler | undefined;
  if (!found) throw new Error(`no ${event} listener`);
  return found;
}

function run(status: string, id = 'run-1') {
  return {
    id,
    automationId: 'auto-1',
    status,
    triggerKind: 'manual',
    startedAt: 1_000,
    finishedAt: status === 'done' ? 4_000 : null,
    error: null,
  };
}

describe('automation telemetry', () => {
  beforeEach(() => {
    mocks.capture.mockClear();
  });

  // 1a6068990c (#2649), dedupe half: per-run start state is released when the run completes. Its
  // duration_ms clamp in the telemetry service is mocked away and is not tested.
  it('reports each run start once, then forgets the run when it completes', () => {
    const stepCompleted = handler('run:step-completed');
    stepCompleted(run('provisioning_workspace'));
    stepCompleted(run('provisioning_workspace'));
    stepCompleted(run('done'));
    const names = () => mocks.capture.mock.calls.map(([name]) => name);
    expect(names()).toEqual(['automation_run_started', 'automation_run_completed']);

    // Released: a later start event with the same id is reported again.
    stepCompleted(run('provisioning_workspace'));
    stepCompleted(run('done'));
    expect(names()).toEqual([
      'automation_run_started',
      'automation_run_completed',
      'automation_run_started',
      'automation_run_completed',
    ]);
  });
});
