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

  // db91880011 (#2649): a conversation config without a prompt crashed the listener.
  it('reports automation creation when the conversation config has no prompt', () => {
    const created = handler('automation:created');
    expect(() =>
      created({
        id: 'auto-1',
        projectId: 'project-1',
        enabled: true,
        conversationConfig: { provider: 'claude', autoApprove: false },
      })
    ).not.toThrow();
    expect(mocks.capture).toHaveBeenCalledWith(
      'automation_created',
      expect.objectContaining({ automation_id: 'auto-1', has_initial_prompt: false })
    );

    // A real prompt is still reported, so a constant `false` does not pass.
    created({
      id: 'auto-2',
      projectId: 'project-1',
      enabled: true,
      conversationConfig: { provider: 'claude', autoApprove: false, prompt: ' Review PRs ' },
    });
    expect(mocks.capture).toHaveBeenLastCalledWith(
      'automation_created',
      expect.objectContaining({ automation_id: 'auto-2', has_initial_prompt: true })
    );
  });

  // 1a6068990c (#2649), dedupe half: per-run start/completion state is released when the run
  // completes. Its duration_ms clamp in the telemetry service is mocked away and is not tested.
  it('reports each run start and completion once, then forgets the run', () => {
    const stepCompleted = handler('run:step-completed');
    stepCompleted(run('provisioning_workspace'));
    stepCompleted(run('provisioning_workspace'));
    stepCompleted(run('done'));
    const names = () => mocks.capture.mock.calls.map(([name]) => name);
    expect(names()).toEqual(['automation_run_started', 'automation_run_completed']);

    // Released: later start and completion events with the same id are tracked afresh rather
    // than retained.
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
