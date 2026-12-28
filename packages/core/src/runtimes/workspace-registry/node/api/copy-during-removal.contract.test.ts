import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SleepOptions } from '@emdash/shared/scheduling';
import { ManualClock } from '@emdash/shared/testing';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
import { workspaceRegistryContract } from '#runtimes/workspace-registry/api';
import { COPY_STOP_TIMEOUT_MS } from '#runtimes/workspace-registry/node/background-steps';
import { createRegistryGitContext } from '#runtimes/workspace-registry/node/git-context';
import type { GitWork } from '#runtimes/workspace-registry/node/git-schedule';
import { getLifecycleStep } from '#runtimes/workspace-registry/node/lifecycle';
import {
  workspaceRegistryStore,
  type WorkspaceRegistryDb,
} from '#runtimes/workspace-registry/node/persistence/store';
import { WorkspaceRegistryRuntime } from '#runtimes/workspace-registry/node/runtime';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';
import { eventually, exists, git, readRecords } from '../registry-test-support';
import { createWorkspaceRegistryController } from './controller';

// The background artifact copy against the verbs that remove or stop a worktree: a delete
// or deactivate that lands while the copy runs stops it first, so nothing is written into
// the worktree afterwards. Deterministic: every background-tier budget slot (the copy's
// check-ignore and each entry's clone) waits for the test's gate, and the verb is known
// to be waiting for the copy when it starts its bounded wait on the manual clock.

describe('workspace registry: artifact copy during removal', () => {
  let root: string;
  let repoPath: string;
  let worktreePath: string;
  let handle: TempStoreHandle<WorkspaceRegistryDb>;
  let runtime: WorkspaceRegistryRuntime;
  let wire: TestWire<typeof workspaceRegistryContract>;
  let openGate: () => void;
  let copyParked: Promise<void>;
  let verbWaitsForCopy: Promise<void>;
  let clock: ManualClock;
  const inFlight: Array<Promise<unknown>> = [];

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-copy-removal-')));
    handle = await workspaceRegistryStore.openTemp();
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let parked = () => {};
    copyParked = new Promise<void>((resolve) => {
      parked = resolve;
    });
    const gitContext = createRegistryGitContext();
    const run = gitContext.schedule.run.bind(gitContext.schedule);
    gitContext.schedule.run = (<T>(work: GitWork, task: () => Promise<T> | T): Promise<T> => {
      if (work.tier !== 'background') return run(work, task);
      parked();
      const result = gate.then(() => run(work, task));
      inFlight.push(result.catch(() => undefined));
      return result;
    }) as typeof gitContext.schedule.run;
    clock = new ManualClock(10_000);
    const sleep = clock.sleep.bind(clock);
    let waiting = () => {};
    verbWaitsForCopy = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    clock.sleep = (delayMs: number, options?: SleepOptions) => {
      if (delayMs === COPY_STOP_TIMEOUT_MS) waiting();
      return sleep(delayMs, options);
    };
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock,
      gitContext,
    });
    wire = createTestWire(workspaceRegistryContract, createWorkspaceRegistryController(runtime));

    repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath);
    git(repoPath, 'init', '--initial-branch=main');
    await fs.writeFile(path.join(repoPath, '.gitignore'), '.env\nnode_modules/\n');
    await fs.writeFile(path.join(repoPath, 'README.md'), '# repo\n');
    git(repoPath, 'add', '.');
    git(repoPath, 'commit', '-m', 'initial');
    await fs.writeFile(path.join(repoPath, '.env'), 'SECRET=1\n');
    await fs.mkdir(path.join(repoPath, 'packages', 'a', 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'packages', 'a', 'node_modules', 'x.js'), 'x\n');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const patched = await wire.client.patchPersonalProjectConfig({
      workspaceId: 'ws-repo',
      patch: { preservePatterns: ['.env', 'packages/a/node_modules'] },
    });
    expect(patched).toMatchObject({ success: true });

    worktreePath = path.join(root, 'wt');
    const created = await wire.client.createWorktree({
      workspaceId: 'ws-wt',
      repositoryId: 'ws-repo',
      branch: 'feature/wt',
      baseRef: 'main',
      path: worktreePath,
      preservePatterns: [],
    });
    expect(created).toMatchObject({ success: true });
    await copyParked;
  });

  afterEach(async () => {
    openGate();
    await Promise.all(inFlight);
    wire.dispose();
    runtime.dispose();
    handle.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  /** Opens the gate once the verb has settled or is waiting for the copy to stop. */
  async function settleAgainstCopy<T>(verb: Promise<T>): Promise<T> {
    await Promise.race([verb, verbWaitsForCopy]);
    openGate();
    const result = await verb;
    // Drain every parked background task, and the ones they start in turn.
    for (let drained = 0; drained < inFlight.length;) {
      const batch = inFlight.slice(drained);
      drained += batch.length;
      await Promise.all(batch);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return result;
  }

  async function records() {
    return readRecords(wire.client);
  }

  it('a delete during the copy removes worktree, branch and record, and nothing comes back', async () => {
    const deleted = await settleAgainstCopy(
      wire.client.deleteWorktree({ workspaceId: 'ws-wt', deleteBranch: true })
    );

    expect(deleted).toMatchObject({ success: true });
    expect(await exists(worktreePath)).toBe(false);
    expect(git(repoPath, 'branch', '--list', 'feature/wt')).toBe('');
    expect(Object.keys(await records())).toEqual(['ws-repo']);
  });

  it('a deactivate during the copy stops it and leaves it pending for the next activation', async () => {
    const deactivated = await settleAgainstCopy(
      wire.client.deactivateWorkspace({ workspaceId: 'ws-wt' })
    );

    expect(deactivated).toMatchObject({ success: true });
    expect(await exists(path.join(worktreePath, '.env'))).toBe(false);
    expect(await exists(path.join(worktreePath, 'packages', 'a', 'node_modules'))).toBe(false);
    const record = (await records())['ws-wt'];
    expect(getLifecycleStep(record?.lifecycle ?? null, 'copy-artifacts')?.status).toBe('pending');
  });

  it('cleaning artifacts during the copy stops it first and leaves it pending', async () => {
    const cleaned = await settleAgainstCopy(wire.client.cleanArtifacts({ workspaceId: 'ws-wt' }));

    expect(cleaned).toMatchObject({ success: true });
    expect(await exists(path.join(worktreePath, '.env'))).toBe(false);
    expect((await fs.readdir(worktreePath)).filter((name) => name.endsWith('-tmp'))).toEqual([]);
    const record = (await records())['ws-wt'];
    expect(getLifecycleStep(record?.lifecycle ?? null, 'copy-artifacts')?.status).toBe('pending');
  });

  it('a delete whose copy does not stop in time refuses as busy and removes nothing', async () => {
    // The copy stays parked on its budget slot, so it cannot observe the cancellation.
    const deleting = wire.client.deleteWorktree({ workspaceId: 'ws-wt', deleteBranch: true });
    await verbWaitsForCopy;
    await clock.advanceBy(COPY_STOP_TIMEOUT_MS);

    const refused = await deleting;
    expect(refused).toMatchObject({
      success: false,
      error: {
        type: 'remove-failed',
        class: 'transient',
        message: expect.stringContaining('busy'),
      },
    });
    expect(await exists(path.join(worktreePath, 'README.md'))).toBe(true);
    expect(git(repoPath, 'branch', '--list', 'feature/wt')).not.toBe('');
    expect((await records())['ws-wt']?.lastRemovalAttempt).toMatchObject({ class: 'transient' });

    // Once the copy has stopped (writing nothing), the retry finishes.
    const retried = await settleAgainstCopy(
      wire.client.deleteWorktree({ workspaceId: 'ws-wt', deleteBranch: true })
    );
    expect(retried).toMatchObject({ success: true });
    expect(await exists(worktreePath)).toBe(false);
  });

  it('deactivating with setup scripts settles even while the copy cannot stop', async () => {
    const patched = await wire.client.patchPersonalProjectConfig({
      workspaceId: 'ws-repo',
      patch: { scripts: { setup: 'true', run: 'true' } },
    });
    expect(patched).toMatchObject({ success: true });
    expect(await wire.client.activateWorkspace({ workspaceId: 'ws-wt' })).toMatchObject({
      success: true,
    });

    // The activation's setup chain waits for the parked copy; deactivation must not.
    const deactivating = wire.client.deactivateWorkspace({ workspaceId: 'ws-wt' });
    await verbWaitsForCopy;
    await clock.advanceBy(COPY_STOP_TIMEOUT_MS);

    expect(await deactivating).toMatchObject({ success: true });
  });

  it('a worktree replaced and registered again during the copy gets neither files nor steps', async () => {
    const scans = vi.spyOn(runtime.scanner, 'executeScanRequest');
    git(repoPath, 'worktree', 'remove', '--force', worktreePath);
    await fs.mkdir(worktreePath);
    git(worktreePath, 'init', '--initial-branch=main');

    // The copy is still parked: registering must not wait for it.
    const registered = await wire.client.createWorkspace({
      workspaceId: 'ws-wt',
      path: worktreePath,
    });
    expect(registered).toMatchObject({
      success: true,
      data: { kind: 'repository', creation: null, lastCreateOutcome: null, lifecycle: null },
    });
    openGate();
    // Every background step asks for a scan once its last write is done.
    await eventually(() => {
      expect(scans).toHaveBeenCalledWith({ kind: 'workspace', id: 'ws-wt', mode: 'full' });
      expect(scans).toHaveBeenCalledWith({ kind: 'workspace', id: 'ws-repo', mode: 'refs' });
    });

    expect(await fs.readdir(worktreePath)).toEqual(['.git']);
    expect((await records())['ws-wt']).toMatchObject({ kind: 'repository', lifecycle: null });
  });
});
