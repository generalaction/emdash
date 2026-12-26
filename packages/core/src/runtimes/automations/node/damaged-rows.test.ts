import { ok } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { ManualClock } from '@emdash/shared/testing';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
import type { AutomationRun, AutomationRunStatus } from '../api/run';
import { AutomationDeploymentStore } from './persistence/deployment-store';
import { AutomationRunStore } from './persistence/run-store';
import { automationDeployments, automationRuns } from './persistence/schema';
import { automationsStore, type AutomationsDb } from './persistence/store';
import type { AutomationSessionPort } from './ports/session-start';
import { AutomationsRuntime } from './runtime';
import { configSnapshot, deployment, worktree } from './testing/deployment';

const MINUTE = 60_000;
const START = Date.UTC(2026, 6, 16, 8, 59);
const DAILY = { expr: '0 9 * * *', tz: 'UTC' };

type Damage = 'malformed JSON' | 'missing version' | 'schema-invalid JSON' | 'mismatched columns';
const DAMAGE: Damage[] = [
  'malformed JSON',
  'missing version',
  'schema-invalid JSON',
  'mismatched columns',
];
const ACTIVE: AutomationRunStatus[] = [
  'scheduled',
  'queued',
  'provisioning_workspace',
  'starting_session',
];

function damagePayload(payload: string, damage: Damage): string {
  const value = JSON.parse(payload) as Record<string, unknown>;
  switch (damage) {
    case 'malformed JSON':
      return payload.slice(0, payload.length / 2);
    case 'missing version':
      return JSON.stringify({ ...value, version: undefined });
    case 'schema-invalid JSON':
      return JSON.stringify({ version: '1' });
    case 'mismatched columns':
      return JSON.stringify({ ...value, id: 'other', automationId: 'other' });
  }
}

// Production builds skip versioned-schema validation, so damage must be caught in both modes.
describe.each(['test', 'production'])('damaged automation rows (NODE_ENV=%s)', (nodeEnv) => {
  let handle: TempStoreHandle<AutomationsDb>;
  let clock: ManualClock;
  let deployments: AutomationDeploymentStore;
  let runs: AutomationRunStore;
  let runtime: AutomationsRuntime;
  let executed: string[];
  let errors: string[];
  let startSession: AutomationSessionPort['start'];

  beforeEach(async () => {
    vi.stubEnv('NODE_ENV', nodeEnv);
    handle = await automationsStore.openTemp();
    clock = new ManualClock(START);
    deployments = new AutomationDeploymentStore(handle);
    runs = new AutomationRunStore(handle);
    executed = [];
    errors = [];
    startSession = () => Promise.resolve(ok({ sessionId: 'session-1' }));
    const record = (message: string) => errors.push(message);
    const logger = { debug() {}, info() {}, warn() {}, error: record } as unknown as Logger;
    runtime = new AutomationsRuntime({
      handle,
      clock,
      logger,
      tickIntervalMs: MINUTE,
      workspacePort: {
        provision: ({ runId }) => {
          executed.push(runs.getRun(runId)?.automationId ?? 'unknown');
          return Promise.resolve(ok({ workspace: worktree, branchName: 'emdash-abc' }));
        },
      },
      sessionPort: { start: (input) => startSession(input) },
    });
  });

  afterEach(async () => {
    await runtime.dispose();
    handle.close();
    vi.unstubAllEnvs();
  });

  function deploy(automationId: string): void {
    deployments.upsertDeployment(deployment({ automationId, schedule: DAILY }), START);
  }

  function insertRun(
    id: string,
    automationId: string,
    status: AutomationRunStatus,
    scheduledAt: number | null = null
  ): AutomationRun {
    const run = runs.insertRun({
      id,
      automationId,
      status,
      triggerKind: scheduledAt === null ? 'manual' : 'cron',
      configSnapshot: { ...configSnapshot, schedule: DAILY },
      generatedName: id,
      scheduledAt,
      deadlineAt: null,
      startedAt: null,
      finishedAt: null,
      workspace: null,
      branchName: null,
      conversationId: null,
      sessionId: null,
      error: null,
    });
    if (!run) throw new Error(`run ${id} was not inserted`);
    return run;
  }

  function rawRun(id: string) {
    return handle.db.select().from(automationRuns).where(eq(automationRuns.id, id)).get();
  }

  function damageRun(id: string, damage: Damage = 'malformed JSON'): string {
    const payload = damagePayload(rawRun(id)!.payload, damage);
    handle.db.update(automationRuns).set({ payload }).where(eq(automationRuns.id, id)).run();
    return payload;
  }

  function damageDeployment(automationId: string, damage: Damage = 'malformed JSON'): void {
    const where = eq(automationDeployments.automationId, automationId);
    const row = handle.db.select().from(automationDeployments).where(where).get();
    const payload = damagePayload(row!.payload, damage);
    handle.db.update(automationDeployments).set({ payload }).where(where).run();
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  describe.each(DAMAGE)('%s', (damage) => {
    it.each(ACTIVE)('a %s run neither stops the others nor its own automation', async (status) => {
      deploy('auto-damaged');
      deploy('auto-healthy');
      insertRun('damaged', 'auto-damaged', status, status === 'scheduled' ? START + MINUTE : null);
      const payload = damageRun('damaged', damage);

      runtime.start();
      expect(rawRun('damaged')).toMatchObject({ status: 'failed', payload });

      await clock.advanceBy(MINUTE);
      await settle();
      expect(executed.sort()).toEqual(['auto-damaged', 'auto-healthy']);
      expect(errors).toEqual(['Skipping damaged automation run']);
    });

    it('a deployment stops only its own automation until it is deployed again', async () => {
      deploy('auto-damaged');
      deploy('auto-healthy');
      insertRun('waiting', 'auto-damaged', 'queued');
      damageDeployment('auto-damaged', damage);

      runtime.start();
      expect(runs.getRun('waiting')).toMatchObject({
        status: 'skipped',
        error: { code: 'deployment_unreadable' },
      });
      await clock.advanceBy(MINUTE);
      await settle();
      expect(executed).toEqual(['auto-healthy']);
      expect(errors).toEqual(['Skipping damaged automation deployment']);

      // The damaged row's revision is unknown, so the same revision repairs it.
      const repaired = deployment({ automationId: 'auto-damaged', schedule: DAILY });
      expect(await runtime.deploy(repaired)).toEqual(
        ok({ deployment: repaired, deployedAt: clock.now() })
      );
      expect(runs.getScheduledRun('auto-damaged')?.scheduledAt).toBeGreaterThan(clock.now());
      expect((await runtime.startRun({ automationId: 'auto-damaged' })).success).toBe(true);
      await settle();
      expect(executed).toEqual(['auto-healthy', 'auto-damaged']);
    });
  });

  it('rows damaged while running do not stop later ticks', async () => {
    deploy('auto-damaged');
    deploy('auto-healthy');
    runtime.start();
    damageRun(runs.getScheduledRun('auto-damaged')!.id);

    await clock.advanceBy(MINUTE);
    await settle();
    expect(executed).toEqual(['auto-healthy']);
    expect(runs.getScheduledRun('auto-damaged')?.scheduledAt).toBeGreaterThan(START + MINUTE);
  });

  it('healthy runs behind more damaged rows than any limit still run', async () => {
    deploy('auto-due');
    deploy('auto-queued');
    for (let i = 0; i < 120; i += 1) {
      insertRun(`due-${i}`, `gone-${i}`, 'scheduled', START - 2 * MINUTE);
      insertRun(`queued-${i}`, `gone-${i}`, 'queued');
      damageRun(`due-${i}`);
      damageRun(`queued-${i}`);
    }
    insertRun('healthy-due', 'auto-due', 'scheduled', START - MINUTE);
    insertRun('healthy-queued', 'auto-queued', 'queued');

    // The lists look past damage by themselves, without relying on a reconcile having ended it.
    expect(runs.listDueScheduledRuns(START, 100).map((run) => run.id)).toEqual(['healthy-due']);
    expect(runs.listQueuedRuns(1).map((run) => run.id)).toEqual(['healthy-queued']);

    runtime.start();
    await settle();
    expect(executed.sort()).toEqual(['auto-due', 'auto-queued']);
    expect(runs.listRunsInStatuses(ACTIVE).every((run) => run.status === 'scheduled')).toBe(true);
  });

  it('history pages stay full and cursors keep moving across damaged rows', () => {
    for (let i = 1; i <= 9; i += 1) insertRun(`run-${i}`, 'auto-1', 'done');
    for (const i of [2, 3, 4, 8, 9]) damageRun(`run-${i}`);

    const page = runtime.listRuns({ automationId: 'auto-1', limit: 3 });
    expect(page.success && page.data.runs.map((run) => run.id)).toEqual([
      'run-7',
      'run-6',
      'run-5',
    ]);
    const changed = runtime.listChangedRuns({ automationId: 'auto-1', sinceSeq: 1, limit: 1 });
    expect(changed).toMatchObject({ data: { runs: [{ id: 'run-5' }], nextSeq: 5 } });
    const end = runtime.listChangedRuns({ automationId: 'auto-1', sinceSeq: 7, limit: 1 });
    expect(end).toEqual(ok({ runs: [], nextSeq: 7 }));
    const overview = runtime.getRunOverview({ automationId: 'auto-1' });
    expect(overview).toMatchObject({ data: { latestRun: { id: 'run-7' } } });
    expect(runtime.getRun({ automationId: 'auto-1', runId: 'run-9' })).toEqual(ok({ run: null }));
    expect(rawRun('run-9')?.status).toBe('done');
  });

  it('a damaged automation can still be removed', async () => {
    deploy('auto-damaged');
    insertRun('damaged', 'auto-damaged', 'queued');
    damageRun('damaged');
    damageDeployment('auto-damaged');

    expect(await runtime.startRun({ automationId: 'auto-damaged' })).toMatchObject({
      error: { type: 'automation-not-found', message: expect.stringContaining('damaged') },
    });
    expect(await runtime.remove({ automationId: 'auto-damaged' })).toEqual(ok(undefined));
    expect(handle.db.select().from(automationDeployments).all()).toEqual([]);
    expect(handle.db.select().from(automationRuns).all()).toEqual([]);
  });

  it('removing an automation aborts its worker when the running row is damaged', async () => {
    let signal: AbortSignal | undefined;
    startSession = (input) => {
      signal = input.signal;
      return new Promise((resolve) => {
        input.signal.addEventListener('abort', () => resolve(ok({ sessionId: null })));
      });
    };
    deploy('auto-1');
    const started = await runtime.startRun({ automationId: 'auto-1' });
    if (!started.success) throw new Error('startRun failed');
    await settle();
    damageRun(started.data.run.id);
    expect(signal?.aborted).toBe(false);

    expect(await runtime.remove({ automationId: 'auto-1' })).toEqual(ok(undefined));
    expect(signal?.aborted).toBe(true);
  });

  it.each([null, START + 365 * 24 * 60 * MINUTE])(
    'a scheduled run whose time column became %s does not hold the scheduled slot',
    async (scheduledAt) => {
      deploy('auto-1');
      insertRun('damaged', 'auto-1', 'scheduled', START + MINUTE);
      const where = eq(automationRuns.id, 'damaged');
      handle.db.update(automationRuns).set({ scheduledAt }).where(where).run();

      runtime.start();
      expect(rawRun('damaged')?.status).toBe('failed');
      await clock.advanceBy(MINUTE);
      await settle();
      expect(executed).toEqual(['auto-1']);
    }
  );

  it('a run damaged while in flight ends without starting a session', async () => {
    deploy('auto-1');
    const started = await runtime.startRun({ automationId: 'auto-1' });
    if (!started.success) throw new Error('startRun failed');
    damageRun(started.data.run.id);
    await settle();
    expect(rawRun(started.data.run.id)?.status).toBe('failed');
    expect(errors).toEqual(['Skipping damaged automation run']);
  });

  it('a stored schedule cron rejects stops only its own automation', () => {
    const schedule = { expr: '0 9 * * *', tz: 'Not/AZone' };
    deployments.upsertDeployment(deployment({ automationId: 'auto-bad', schedule }), START);
    deploy('auto-healthy');
    runtime.start();
    expect(runs.getScheduledRun('auto-healthy')).not.toBeNull();
    expect(runs.getScheduledRun('auto-bad')).toBeNull();
    expect(errors).toEqual(['Automation schedule cannot be evaluated']);
  });
});
