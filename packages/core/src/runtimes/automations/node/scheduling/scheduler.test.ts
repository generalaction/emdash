import { ManualClock } from '@emdash/shared/testing';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_HOST_REF } from '#primitives/host/api';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
import type { AutomationDeployment } from '../../api/deployment';
import type { AutomationRun } from '../../api/run';
import { AutomationDeploymentStore } from '../persistence/deployment-store';
import { AutomationRunStore } from '../persistence/run-store';
import { automationRuns } from '../persistence/schema';
import type { AutomationsDb } from '../persistence/store';
import { automationsStore } from '../persistence/store';
import { AutomationRunTransitions } from '../runs/transitions';
import { AutomationScheduler } from './scheduler';
const MINUTE = 60000;
const START = Date.UTC(2026, 6, 16, 8, 59);
function deployment(overrides: Partial<AutomationDeployment> = {}): AutomationDeployment {
  return {
    automationId: 'auto-1',
    enabled: true,
    name: 'Nightly',
    schedule: { expr: '0 9 * * *', tz: 'UTC' },
    agent: {
      type: 'acp',
      start: {
        providerId: 'claude',
        initialQueue: [{ text: 'Review open PRs' }],
      },
    },
    workspace: {
      kind: 'worktree',
      repository: {
        host: LOCAL_HOST_REF,
        path: { root: { kind: 'posix' }, segments: ['repo'] },
      },
      worktreePoolPath: {
        root: { kind: 'posix' },
        segments: ['worktrees', 'repo-12345678'],
      },
      baseRemote: 'origin',
      preservePatterns: ['.env*'],
      git: {
        kind: 'create-branch',
        fromBranch: { type: 'local', branch: 'main' },
        pushRemote: null,
      },
    },
    revision: 1,
    ...overrides,
  };
}
async function createHarness(options: {
  deployments?: AutomationDeployment[];
  execute?: (run: AutomationRun, signal: AbortSignal) => Promise<void>;
  maxConcurrentRuns?: number;
}) {
  const handle = await automationsStore.openTemp();
  const clock = new ManualClock(START);
  const deploymentStore = new AutomationDeploymentStore(handle);
  for (const item of options.deployments ?? [deployment()]) {
    deploymentStore.upsertDeployment(item, START);
  }
  const runStore = new AutomationRunStore(handle);
  const changed: AutomationRun[] = [];
  const transitions = new AutomationRunTransitions({
    runStore,
    onRunChanged: (run) => changed.push(run),
  });
  let identity = 0;
  const execute = vi.fn(options.execute ?? (async () => {}));
  const scheduler = new AutomationScheduler({
    clock,
    deploymentStore,
    runStore,
    transitions,
    execute,
    maxConcurrentRuns: options.maxConcurrentRuns,
    onRunChanged: (run) => changed.push(run),
    createRunIdentity: () => {
      identity += 1;
      return { id: `run-${identity}`, generatedName: `automation-${identity}` };
    },
  });
  return { changed, clock, deploymentStore, execute, handle, runStore, scheduler, transitions };
}
const schedulers: AutomationScheduler[] = [];
const handles: TempStoreHandle<AutomationsDb>[] = [];
afterEach(async () => {
  for (const scheduler of schedulers.splice(0)) await scheduler.stop();
  for (const handle of handles.splice(0)) handle.close();
});
describe('AutomationScheduler', () => {
  it('self-heals one future scheduled run for every enabled deployment', async () => {
    const harness = await createHarness({
      deployments: [
        deployment(),
        deployment({ automationId: 'auto-2', enabled: false }),
        deployment({ automationId: 'auto-3' }),
      ],
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    harness.scheduler.reconcile();
    const scheduled = ['auto-1', 'auto-2', 'auto-3']
      .flatMap((automationId) =>
        harness.runStore.listChangedRuns({ sinceSeq: 0, automationId, limit: 100 })
      )
      .filter((run) => run.status === 'scheduled');
    expect(scheduled).toHaveLength(2);
    expect(scheduled.map((run) => run.automationId).sort()).toEqual(['auto-1', 'auto-3']);
    expect(scheduled.every((run) => run.scheduledAt === START + MINUTE)).toBe(true);
    expect(scheduled.every((run) => run.deadlineAt === START + 24 * 60 * MINUTE + MINUTE)).toBe(
      true
    );
    expect(harness.changed.filter((run) => run.status === 'scheduled')).toHaveLength(2);
  });
  it('queues and claims a due cron run, then schedules its next occurrence', async () => {
    const harness = await createHarness({});
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    await harness.clock.advanceBy(MINUTE);
    await harness.scheduler.idle();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.execute.mock.calls[0]?.[0]).toMatchObject({
      automationId: 'auto-1',
      status: 'provisioning_workspace',
      triggerKind: 'cron',
      startedAt: START + MINUTE,
    });
    expect(harness.runStore.getScheduledRun('auto-1')).toMatchObject({
      scheduledAt: START + 24 * 60 * MINUTE + MINUTE,
    });
  });
  it('marks in-flight runs failed during startup recovery', async () => {
    const harness = await createHarness({});
    harness.runStore.insertRun({
      id: 'stuck-run',
      automationId: 'auto-1',
      status: 'starting_session',
      triggerKind: 'manual',
      configSnapshot: deployment(),
      generatedName: 'stuck',
      scheduledAt: null,
      deadlineAt: null,
      startedAt: START - MINUTE,
      finishedAt: null,
      workspace: {
        host: LOCAL_HOST_REF,
        path: { root: { kind: 'posix' }, segments: ['worktrees', 'stuck'] },
      },
      branchName: 'stuck',
      conversationId: null,
      sessionId: null,
      error: null,
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    expect(harness.runStore.getRun('stuck-run')).toMatchObject({
      status: 'failed',
      finishedAt: START,
      error: { step: 'start_session', code: 'interrupted_by_restart' },
    });
  });
  it('starts a manual run immediately from a deployment snapshot', async () => {
    const harness = await createHarness({});
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    const run = harness.scheduler.runNow(deployment());
    await harness.scheduler.idle();
    // Draining is synchronous, so the returned run is already claimed.
    expect(run).toMatchObject({
      automationId: 'auto-1',
      status: 'provisioning_workspace',
      triggerKind: 'manual',
      scheduledAt: null,
      deadlineAt: null,
      startedAt: START,
    });
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.execute.mock.calls[0]?.[0]).toMatchObject({
      id: run.id,
      status: 'provisioning_workspace',
      startedAt: START,
    });
  });
  it('bounds concurrent workers', async () => {
    const releases: Array<() => void> = [];
    const harness = await createHarness({
      deployments: [
        deployment(),
        deployment({ automationId: 'auto-2' }),
        deployment({ automationId: 'auto-3' }),
      ],
      maxConcurrentRuns: 2,
      execute: () => new Promise<void>((resolve) => releases.push(resolve)),
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    harness.scheduler.runNow(deployment());
    harness.scheduler.runNow(deployment({ automationId: 'auto-2' }));
    harness.scheduler.runNow(deployment({ automationId: 'auto-3' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.execute).toHaveBeenCalledTimes(2);
    releases.shift()?.();
    releases.shift()?.();
    await vi.waitFor(() => {
      expect(harness.execute).toHaveBeenCalledTimes(3);
    });
    releases.shift()?.();
    await harness.scheduler.idle();
    expect(harness.execute).toHaveBeenCalledTimes(3);
  });
  it('skips a queued run while the same automation is already executing', async () => {
    let release: (() => void) | undefined;
    const harness = await createHarness({
      maxConcurrentRuns: 2,
      execute: () => new Promise<void>((resolve) => (release = resolve)),
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.runNow(deployment());
    await vi.waitFor(() => {
      expect(harness.execute).toHaveBeenCalledTimes(1);
    });
    const overlapping = harness.scheduler.runNow(deployment());
    await vi.waitFor(() => {
      expect(harness.runStore.getRun(overlapping.id)?.status).toBe('skipped');
    });
    expect(harness.runStore.getRun(overlapping.id)?.error).toMatchObject({
      step: 'queue',
      code: 'previous_running',
    });
    release?.();
    await harness.scheduler.idle();
  });
  it('stop aborts in-flight workers and awaits them', async () => {
    const aborts: string[] = [];
    const harness = await createHarness({
      execute: (run, signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            aborts.push(run.id);
            resolve();
          });
        }),
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const run = harness.scheduler.runNow(deployment());
    await vi.waitFor(() => {
      expect(harness.execute).toHaveBeenCalledTimes(1);
    });
    await harness.scheduler.stop();
    expect(aborts).toEqual([run.id]);
  });
  it('does not start queued work after stop', async () => {
    let release: (() => void) | undefined;
    const harness = await createHarness({
      deployments: [deployment(), deployment({ automationId: 'auto-2' })],
      maxConcurrentRuns: 1,
      execute: (_run, signal) =>
        new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => resolve());
        }),
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    harness.scheduler.runNow(deployment());
    await vi.waitFor(() => {
      expect(harness.execute).toHaveBeenCalledTimes(1);
    });
    const waiting = harness.scheduler.runNow(deployment({ automationId: 'auto-2' }));
    expect(waiting.status).toBe('queued');
    await harness.scheduler.stop();
    release?.();
    await harness.scheduler.idle();
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.runStore.getRun(waiting.id)?.status).toBe('queued');
  });
  it('replaces a scheduled run when the deployment schedule changes', async () => {
    const harness = await createHarness({});
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const original = harness.runStore.getScheduledRun('auto-1');
    expect(original).not.toBeNull();
    if (!original) return;
    harness.deploymentStore.upsertDeployment(
      deployment({ revision: 2, schedule: { expr: '30 9 * * *', tz: 'UTC' } }),
      START
    );
    harness.scheduler.reconcile();
    expect(harness.runStore.getRun(original.id)).toMatchObject({
      status: 'skipped',
      error: { step: 'queue', code: 'redeployed' },
    });
    const replacement = harness.runStore.getScheduledRun('auto-1');
    expect(replacement?.id).not.toBe(original.id);
    expect(replacement?.scheduledAt).toBe(START + 31 * MINUTE);
  });
  it('fires a scheduled run with the settings deployed after it was scheduled (#3598)', async () => {
    const harness = await createHarness({});
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const edited = deployment({
      revision: 2,
      name: 'Nightly v2',
      agent: {
        type: 'tui',
        start: {
          providerId: 'codex',
          model: 'gpt-5',
          autoApprove: false,
          initialPrompt: 'prompt v2',
        },
      },
      workspace: {
        kind: 'directory',
        path: { host: LOCAL_HOST_REF, path: { root: { kind: 'posix' }, segments: ['other'] } },
      },
    });
    harness.deploymentStore.upsertDeployment(edited, START);
    harness.scheduler.reconcile();

    await harness.clock.advanceBy(MINUTE);
    await harness.scheduler.idle();

    expect(harness.execute).toHaveBeenCalledTimes(1);
    const run = harness.execute.mock.calls[0]![0];
    expect(run.scheduledAt).toBe(START + MINUTE);
    expect(run.configSnapshot).toEqual({
      name: edited.name,
      schedule: edited.schedule,
      agent: edited.agent,
      workspace: edited.workspace,
    });
    expect(harness.runStore.getRun(run.id)?.configSnapshot).toEqual(run.configSnapshot);
  });
  it('keeps the settings a run started with when an edit lands during the run', async () => {
    let release: (() => void) | undefined;
    const harness = await createHarness({
      execute: (_run, signal) =>
        new Promise<void>((resolve) => {
          release = resolve;
          signal.addEventListener('abort', () => resolve());
        }),
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    await harness.clock.advanceBy(MINUTE);
    expect(harness.execute).toHaveBeenCalledTimes(1);
    const started = harness.execute.mock.calls[0]![0];

    const edited = deployment({ revision: 2, name: 'Edited mid-run' });
    harness.deploymentStore.upsertDeployment(edited, START + MINUTE);
    harness.scheduler.reconcile();
    release?.();
    await harness.scheduler.idle();

    expect(started.configSnapshot.name).toBe('Nightly');
    expect(harness.runStore.getRun(started.id)?.configSnapshot).toEqual(started.configSnapshot);
  });
  it('claims a queued manual run with the settings current when capacity frees up', async () => {
    let release: (() => void) | undefined;
    const harness = await createHarness({
      deployments: [deployment(), deployment({ automationId: 'auto-2' })],
      maxConcurrentRuns: 1,
      execute: (run, signal) =>
        run.automationId === 'auto-1'
          ? new Promise<void>((resolve) => {
              release = resolve;
              signal.addEventListener('abort', () => resolve());
            })
          : Promise.resolve(),
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    harness.scheduler.runNow(deployment());
    await vi.waitFor(() => {
      expect(harness.execute).toHaveBeenCalledTimes(1);
    });
    const waiting = harness.scheduler.runNow(deployment({ automationId: 'auto-2' }));
    expect(waiting.status).toBe('queued');

    harness.deploymentStore.upsertDeployment(
      deployment({ automationId: 'auto-2', revision: 2, name: 'Queued edit' }),
      START
    );
    release?.();
    await harness.scheduler.idle();

    expect(harness.execute).toHaveBeenCalledTimes(2);
    expect(harness.execute.mock.calls[1]![0].configSnapshot.name).toBe('Queued edit');
  });
  it('does not fire a scheduled run whose automation was disabled before it was due', async () => {
    const harness = await createHarness({});
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const scheduled = harness.runStore.getScheduledRun('auto-1');
    harness.deploymentStore.upsertDeployment(deployment({ revision: 2, enabled: false }), START);

    await harness.clock.advanceBy(MINUTE);
    await harness.scheduler.idle();

    expect(harness.execute).not.toHaveBeenCalled();
    expect(harness.runStore.getRun(scheduled!.id)).toMatchObject({
      status: 'skipped',
      error: { step: 'queue', code: 'automation_disabled' },
    });
  });
  it('cancelRun returns null only for unknown runs and is idempotent for terminal runs', async () => {
    const harness = await createHarness({});
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    expect(harness.scheduler.cancelRun('missing')).toBeNull();
    const run = harness.scheduler.runNow(deployment());
    await harness.scheduler.idle();
    const cancelled = harness.scheduler.cancelRun(run.id);
    expect(cancelled).toMatchObject({ id: run.id, status: 'cancelled' });
    const repeat = harness.scheduler.cancelRun(run.id);
    expect(repeat).toMatchObject({ id: run.id, status: 'cancelled' });
  });

  it('cancelled scheduled run is not recreated by reconcile', async () => {
    const harness = await createHarness({});
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const scheduled = harness.runStore.getScheduledRun('auto-1');
    expect(scheduled).not.toBeNull();
    if (!scheduled) return;

    expect(harness.scheduler.cancelRun(scheduled.id)).toMatchObject({
      status: 'skipped',
      error: { code: 'cancelled' },
    });
    harness.scheduler.reconcile();

    const replacement = harness.runStore.getScheduledRun('auto-1');
    expect(replacement).not.toBeNull();
    expect(replacement?.scheduledAt).toBeGreaterThan(scheduled.scheduledAt!);
  });

  it('does not carry a cancelled run across timezones', async () => {
    const harness = await createHarness({
      deployments: [deployment({ schedule: { expr: '0 9 * * *', tz: 'America/New_York' } })],
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const scheduled = harness.runStore.getScheduledRun('auto-1');
    expect(scheduled?.scheduledAt).toBe(Date.UTC(2026, 6, 16, 13));
    if (!scheduled) return;

    expect(harness.scheduler.cancelRun(scheduled.id)).toMatchObject({
      status: 'skipped',
      error: { code: 'cancelled' },
    });
    harness.deploymentStore.upsertDeployment(
      deployment({ revision: 2, schedule: { expr: '0 9 * * *', tz: 'UTC' } }),
      START
    );
    harness.scheduler.reconcile();

    expect(harness.runStore.getScheduledRun('auto-1')?.scheduledAt).toBe(START + MINUTE);
  });

  it('uses the latest cancelled run for the current schedule', async () => {
    const harness = await createHarness({
      deployments: [deployment({ schedule: { expr: '* * * * *', tz: 'UTC' } })],
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    const cancelled = (id: string, scheduledAt: number): Omit<AutomationRun, 'seq'> => ({
      id,
      automationId: 'auto-1',
      status: 'skipped',
      triggerKind: 'cron',
      configSnapshot: deployment({ schedule: { expr: '* * * * *', tz: 'UTC' } }),
      generatedName: id,
      scheduledAt,
      deadlineAt: scheduledAt + MINUTE,
      startedAt: null,
      finishedAt: scheduledAt,
      workspace: null,
      branchName: null,
      conversationId: null,
      sessionId: null,
      error: { step: 'queue', code: 'cancelled' },
    });
    harness.runStore.insertRun(cancelled('cancelled-earlier', START + MINUTE));
    harness.runStore.insertRun(cancelled('cancelled-later', START + 2 * MINUTE));

    harness.scheduler.start();

    expect(harness.runStore.getScheduledRun('auto-1')?.scheduledAt).toBe(START + 3 * MINUTE);
  });

  it('continues scheduling other automations when a skipped run payload is damaged', async () => {
    const harness = await createHarness({
      deployments: [deployment(), deployment({ automationId: 'auto-2' })],
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.runStore.insertRun({
      id: 'damaged-run',
      automationId: 'auto-1',
      status: 'skipped',
      triggerKind: 'cron',
      configSnapshot: deployment(),
      generatedName: 'damaged-run',
      scheduledAt: START + MINUTE,
      deadlineAt: START + 2 * MINUTE,
      startedAt: null,
      finishedAt: START,
      workspace: null,
      branchName: null,
      conversationId: null,
      sessionId: null,
      error: { step: 'queue', code: 'cancelled' },
    });
    harness.handle.db
      .update(automationRuns)
      .set({ payload: '{broken' })
      .where(eq(automationRuns.id, 'damaged-run'))
      .run();

    harness.scheduler.start();

    expect(harness.runStore.getScheduledRun('auto-1')?.scheduledAt).toBe(START + MINUTE);
    expect(harness.runStore.getScheduledRun('auto-2')?.scheduledAt).toBe(START + MINUTE);
  });

  it('does not advance a schedule after disable and re-enable', async () => {
    const harness = await createHarness({});
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const scheduled = harness.runStore.getScheduledRun('auto-1');
    expect(scheduled?.scheduledAt).toBe(START + MINUTE);
    if (!scheduled) return;

    harness.deploymentStore.upsertDeployment(deployment({ enabled: false, revision: 2 }), START);
    harness.scheduler.reconcile();
    expect(harness.runStore.getRun(scheduled.id)).toMatchObject({
      status: 'skipped',
      error: { code: 'automation_disabled' },
    });

    harness.deploymentStore.upsertDeployment(deployment({ enabled: true, revision: 3 }), START);
    harness.scheduler.reconcile();

    expect(harness.runStore.getScheduledRun('auto-1')?.scheduledAt).toBe(scheduled.scheduledAt);
  });

  it('does not carry a redeployed schedule into the new expression', async () => {
    const harness = await createHarness({
      deployments: [deployment({ schedule: { expr: '0 0 1 1 *', tz: 'UTC' } })],
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const yearly = harness.runStore.getScheduledRun('auto-1');
    expect(yearly?.scheduledAt).toBe(Date.UTC(2027, 0, 1));
    if (!yearly) return;

    harness.deploymentStore.upsertDeployment(
      deployment({ revision: 2, schedule: { expr: '* * * * *', tz: 'UTC' } }),
      START
    );
    harness.scheduler.reconcile();

    expect(harness.runStore.getRun(yearly.id)).toMatchObject({
      status: 'skipped',
      error: { code: 'redeployed' },
    });
    expect(harness.runStore.getScheduledRun('auto-1')?.scheduledAt).toBe(START + MINUTE);
  });

  it('only uses cancelled runs with the current schedule history', async () => {
    const harness = await createHarness({});
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const scheduled = harness.runStore.getScheduledRun('auto-1');
    expect(scheduled?.scheduledAt).toBe(START + MINUTE);
    if (!scheduled) return;

    harness.scheduler.cancelRun(scheduled.id);
    harness.deploymentStore.upsertDeployment(
      deployment({ revision: 2, schedule: { expr: '* * * * *', tz: 'UTC' } }),
      START
    );
    harness.scheduler.reconcile();

    expect(harness.runStore.getScheduledRun('auto-1')?.scheduledAt).toBe(START + MINUTE);
  });

  it('ignores a cancelled run recorded for a different schedule', async () => {
    const harness = await createHarness({
      deployments: [deployment({ schedule: { expr: '0 0 1 1 *', tz: 'UTC' } })],
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    harness.scheduler.start();
    const yearly = harness.runStore.getScheduledRun('auto-1');
    expect(yearly?.scheduledAt).toBe(Date.UTC(2027, 0, 1));
    if (!yearly) return;

    harness.scheduler.cancelRun(yearly.id);
    harness.deploymentStore.upsertDeployment(
      deployment({ revision: 2, schedule: { expr: '* * * * *', tz: 'UTC' } }),
      START
    );
    harness.scheduler.reconcile();

    expect(harness.runStore.getScheduledRun('auto-1')?.scheduledAt).toBe(START + MINUTE);
  });

  it('failure while recording executor failure is logged, not unhandled', async () => {
    const harness = await createHarness({
      execute: async () => {
        throw new Error('executor');
      },
    });
    schedulers.push(harness.scheduler);
    handles.push(harness.handle);
    const markFailed = vi.spyOn(harness.transitions, 'markFailed').mockImplementation(() => {
      throw new Error('recording failed');
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on('unhandledRejection', onUnhandled);
    try {
      harness.scheduler.runNow(deployment());
      await harness.scheduler.idle();
      expect(markFailed).toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
