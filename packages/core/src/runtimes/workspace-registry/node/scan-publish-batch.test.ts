import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScope } from '@emdash/shared/concurrency';
import { ManualClock } from '@emdash/shared/testing';
import type { LiveSource, LiveUpdate } from '@emdash/wire/rpc';
import { pin, remote, snapshot } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
import { workspaceRegistryContract, type WorkspaceRecords } from '#runtimes/workspace-registry/api';
import { createWorkspaceRegistryController } from '#runtimes/workspace-registry/node/api/controller';
import {
  workspaceRegistryStore,
  type WorkspaceRegistryDb,
} from '#runtimes/workspace-registry/node/persistence/store';
import { WorkspaceRegistryRuntime } from '#runtimes/workspace-registry/node/runtime';
import { RegistryScanner } from '#runtimes/workspace-registry/node/scan/scanner';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';

function initGitRepo(repoPath: string): void {
  execFileSync('git', ['init', '--initial-branch=main'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoPath });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: repoPath });
}

async function snapshotOf(source: LiveSource): Promise<WorkspaceRecords> {
  return (await source.snapshot()).data as WorkspaceRecords;
}

async function eventually(assertion: () => void | Promise<void>, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (Date.now() - started > timeoutMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
}

describe('workspace registry scan publish batching', () => {
  let root: string;
  let handle: TempStoreHandle<WorkspaceRegistryDb>;
  let runtime: WorkspaceRegistryRuntime | null;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-scan-batch-')));
    handle = await workspaceRegistryStore.openTemp();
    runtime = null;
  });

  afterEach(async () => {
    runtime?.dispose();
    handle.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('coalesces a repository scan across adoptions, observations, config changes, and vanishes into one publish', async () => {
    const repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    initGitRepo(repoPath);

    const wtPaths: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const wtPath = path.join(root, `wt-${i}`);
      execFileSync('git', ['worktree', 'add', '-b', `branch-${i}`, wtPath], { cwd: repoPath });
      wtPaths.push(wtPath);
    }

    let recordsChangedCalls = 0;
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
      onRecordsChanged: () => {
        recordsChangedCalls += 1;
      },
    });

    const createdRepo = await runtime.createWorkspace({ workspaceId: 'repo-1', path: repoPath });
    expect(createdRepo.success).toBe(true);
    const createdRegisteredWt = await runtime.createWorkspace({
      workspaceId: 'wt-reg',
      path: wtPaths[0]!,
    });
    expect(createdRegisteredWt.success).toBe(true);

    const lease = runtime.recordsHost.acquireState(undefined, 'list');
    const source = await lease.ready();
    const updates: LiveUpdate[] = [];
    const unsubscribe = await source.subscribe((update) => updates.push(update));

    try {
      // First scan adopts the 7 unmanaged worktrees and refreshes the repo + registered worktree.
      recordsChangedCalls = 0;
      updates.length = 0;
      await runtime.scanHost();

      expect(recordsChangedCalls).toBe(1);
      expect(updates).toHaveLength(1);
      const afterFirst = await snapshotOf(source);
      expect(Object.keys(afterFirst)).toHaveLength(9);

      // Update .emdash.json on two worktrees, remove two adopted worktrees, and remove the registered one.
      await fs.writeFile(
        path.join(wtPaths[1]!, '.emdash.json'),
        JSON.stringify({ scripts: { setup: 'echo hi' } })
      );
      await fs.writeFile(
        path.join(wtPaths[2]!, '.emdash.json'),
        JSON.stringify({ scripts: { run: 'echo run' } })
      );
      execFileSync('git', ['worktree', 'remove', '--force', wtPaths[0]!], { cwd: repoPath });
      execFileSync('git', ['worktree', 'remove', '--force', wtPaths[6]!], { cwd: repoPath });
      execFileSync('git', ['worktree', 'remove', '--force', wtPaths[7]!], { cwd: repoPath });

      recordsChangedCalls = 0;
      updates.length = 0;
      await runtime.scanHost();

      expect(recordsChangedCalls).toBe(1);
      expect(updates).toHaveLength(1);

      const afterSecond = await snapshotOf(source);
      // 2 adopted worktrees removed; registered worktree kept as missing; 6 remaining + repo = 7 records
      expect(Object.keys(afterSecond)).toHaveLength(7);
      expect(afterSecond['wt-reg']?.observedStatus).toBe('missing');
      const configUpdated = Object.values(afterSecond).find((r) => r.path === wtPaths[1]);
      expect(configUpdated?.config?.scripts.setup).toBe(false);
      expect(Object.values(afterSecond).some((r) => r.path === wtPaths[6])).toBe(false);
      expect(Object.values(afterSecond).some((r) => r.path === wtPaths[7])).toBe(false);
    } finally {
      unsubscribe();
      await lease.release();
    }
  });

  it('publishes concurrent non-scan mutations immediately and never resurrects a deleted worktree on batch flush', async () => {
    const repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    initGitRepo(repoPath);

    const wt1 = path.join(root, 'wt-1');
    const wt2 = path.join(root, 'wt-2');
    execFileSync('git', ['worktree', 'add', '-b', 'b1', wt1], { cwd: repoPath });
    execFileSync('git', ['worktree', 'add', '-b', 'b2', wt2], { cwd: repoPath });

    let pauseSecond = false;
    const secondGate: { release: (() => void) | null } = { release: null };
    let secondStarted = false;

    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
      createScanner: (landing, deps) =>
        new RegistryScanner(landing, {
          ...deps,
          observe: {
            full: async (workspacePath) => {
              if (pauseSecond && workspacePath === wt2) {
                secondStarted = true;
                await new Promise<void>((resolve) => {
                  secondGate.release = resolve;
                });
              }
              return null;
            },
            refs: async () => null,
          },
        }),
    });

    await runtime.createWorkspace({ workspaceId: 'repo-1', path: repoPath });
    await runtime.createWorkspace({ workspaceId: 'wt-1', path: wt1 });

    const lease = runtime.recordsHost.acquireState(undefined, 'list');
    const source = await lease.ready();
    const updates: LiveUpdate[] = [];
    const unsubscribe = await source.subscribe((update) => updates.push(update));

    try {
      pauseSecond = true;
      const scanPromise = runtime.scanHost();
      await eventually(() => {
        expect(secondStarted).toBe(true);
      });

      // wt-1 has already landed in the scan batch, so no scan publish yet.
      expect(updates).toHaveLength(0);

      // Concurrent non-scan delete of wt-1 and create of an unrelated directory publish immediately.
      const dirPath = path.join(root, 'dir-concurrent');
      await fs.mkdir(dirPath, { recursive: true });
      const deleted = await runtime.deleteWorkspace({ workspaceId: 'wt-1' });
      expect(deleted.success).toBe(true);
      const created = await runtime.createWorkspace({ workspaceId: 'dir-1', path: dirPath });
      expect(created.success).toBe(true);

      expect(updates).toHaveLength(2);
      const midScan = await snapshotOf(source);
      expect(midScan['wt-1']).toBeUndefined();
      expect(midScan['dir-1']).toBeDefined();

      // Release the scan; the batch flush adds wt-2 and must not resurrect wt-1 or clobber dir-1.
      secondGate.release?.();
      await scanPromise;

      expect(updates).toHaveLength(3);
      const finalRecords = await snapshotOf(source);
      expect(finalRecords['wt-1']).toBeUndefined();
      expect(finalRecords['dir-1']).toBeDefined();
      expect(Object.values(finalRecords).some((r) => r.path === wt2)).toBe(true);
    } finally {
      secondGate.release?.();
      unsubscribe();
      await lease.release();
    }
  });

  it('matches by path before admin name when a reused admin name lands on an occupied registered path', async () => {
    const repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    initGitRepo(repoPath);

    const dirA = path.join(root, 'a');
    const dirB = path.join(root, 'b');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });
    const pathA = path.join(dirA, 'x');
    const pathB = path.join(dirB, 'x');

    execFileSync('git', ['worktree', 'add', '-b', 'branch-a', pathA], { cwd: repoPath });

    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
    });

    await runtime.createWorkspace({ workspaceId: 'repo-1', path: repoPath });
    await runtime.createWorkspace({ workspaceId: 'ws-a', path: pathA });
    await runtime.scanHost();

    // Remove /a/x so git frees admin name 'x', then create a new worktree at /b/x reusing admin name 'x'.
    execFileSync('git', ['worktree', 'remove', '--force', pathA], { cwd: repoPath });
    execFileSync('git', ['worktree', 'add', '-b', 'branch-b', pathB], { cwd: repoPath });

    // Register /b/x with gitAdminName still null (e.g. registered before scan observed its admin name).
    await runtime.createWorkspace({ workspaceId: 'ws-b', path: pathB });

    const lease = runtime.recordsHost.acquireState(undefined, 'list');
    const source = await lease.ready();
    try {
      await runtime.scanHost();
      const records = await snapshotOf(source);
      expect(records['ws-b']?.observedStatus).toBe('present');
      expect(records['ws-b']?.path).toBe(pathB);
      expect(records['ws-a']?.observedStatus).toBe('missing');
      expect(records['ws-a']?.path).toBe(pathA);
    } finally {
      await lease.release();
    }
  });

  it('flushes already-persisted records if a repository scan throws mid-way', async () => {
    const repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    initGitRepo(repoPath);

    const wt1 = path.join(root, 'wt-1');
    const wt2 = path.join(root, 'wt-2');
    execFileSync('git', ['worktree', 'add', '-b', 'b1', wt1], { cwd: repoPath });
    execFileSync('git', ['worktree', 'add', '-b', 'b2', wt2], { cwd: repoPath });

    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
      createScanner: (landing, deps) =>
        new RegistryScanner(landing, {
          ...deps,
          observe: {
            full: async (workspacePath) => {
              if (workspacePath === wt2) throw new Error('boom mid-scan');
              return null;
            },
            refs: async () => null,
          },
        }),
    });

    await runtime.createWorkspace({ workspaceId: 'repo-1', path: repoPath });

    const lease = runtime.recordsHost.acquireState(undefined, 'list');
    const source = await lease.ready();
    try {
      await expect(runtime.scanHost()).rejects.toThrow('boom mid-scan');
      const records = await snapshotOf(source);
      // wt-1 was adopted before wt-2 threw and must still be published by the finally flush.
      expect(Object.values(records).some((r) => r.path === wt1)).toBe(true);
    } finally {
      await lease.release();
    }
  });

  it('invalidates projectConfig when a repository scan adopts a worktree', async () => {
    const repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    initGitRepo(repoPath);
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ scripts: { setup: 'repo setup' } })
    );
    execFileSync('git', ['add', '.emdash.json'], { cwd: repoPath });
    execFileSync('git', ['commit', '-m', 'add config'], { cwd: repoPath });

    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
    });
    const wire = createTestWire(
      workspaceRegistryContract,
      createWorkspaceRegistryController(runtime)
    );
    const scope = createScope({ label: 'scan-batch-adopt-config-test' });
    const configs = remote(workspaceRegistryContract.projectConfig, wire.client.projectConfig, {
      scope,
    });

    try {
      await wire.client.createWorkspace({ workspaceId: 'repo-1', path: repoPath });
      const current = configs({ workspaceId: 'repo-1' }).states.current;
      pin(scope, [current]);
      await current.refresh();
      expect(snapshot(current).value?.sources.setup).toHaveLength(1);

      const wtPath = path.join(root, 'wt-adopted');
      execFileSync('git', ['worktree', 'add', '-b', 'branch-adopted', wtPath], { cwd: repoPath });
      await runtime.scanHost();

      await eventually(() => {
        expect(snapshot(current).value?.sources.setup).toHaveLength(1);
      });
    } finally {
      await scope.dispose();
      await wire.dispose();
    }
  });

  it('invalidates a scan-removed worktree projectConfig even when another same-repo publish runs before flush', async () => {
    const repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    initGitRepo(repoPath);

    const wtAdopted = path.join(root, 'wt-adopted');
    const wtSibling = path.join(root, 'wt-sibling');
    execFileSync('git', ['worktree', 'add', '-b', 'branch-adopted', wtAdopted], { cwd: repoPath });
    execFileSync('git', ['worktree', 'add', '-b', 'branch-sibling', wtSibling], { cwd: repoPath });

    let pauseOnRepo = false;
    let repoPaused = false;
    const repoGate: { release: (() => void) | null } = { release: null };

    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
      createScanner: (landing, deps) =>
        new RegistryScanner(landing, {
          ...deps,
          observe: {
            full: async (workspacePath) => {
              if (pauseOnRepo && workspacePath === repoPath) {
                repoPaused = true;
                await new Promise<void>((resolve) => {
                  repoGate.release = resolve;
                });
              }
              return null;
            },
            refs: async () => null,
          },
        }),
    });

    const wire = createTestWire(
      workspaceRegistryContract,
      createWorkspaceRegistryController(runtime)
    );
    const scope = createScope({ label: 'scan-batch-vanish-config-test' });
    const configs = remote(workspaceRegistryContract.projectConfig, wire.client.projectConfig, {
      scope,
    });

    try {
      await wire.client.createWorkspace({ workspaceId: 'repo-1', path: repoPath });
      await wire.client.createWorkspace({ workspaceId: 'wt-sibling', path: wtSibling });
      // Adopt wtAdopted on the first scan.
      await runtime.scanHost();

      const recordsLease = runtime.recordsHost.acquireState(undefined, 'list');
      const recordsSource = await recordsLease.ready();
      const afterAdopt = await snapshotOf(recordsSource);
      await recordsLease.release();
      const adoptedRecord = Object.values(afterAdopt).find((r) => r.path === wtAdopted);
      expect(adoptedRecord).toBeDefined();
      const adoptedId = adoptedRecord!.id;

      const adoptedConfig = configs({ workspaceId: adoptedId }).states.current;
      pin(scope, [adoptedConfig]);
      await adoptedConfig.refresh();
      expect(snapshot(adoptedConfig).status).toBe('live');

      // Remove wtAdopted on disk, then pause the scan after vanished(adoptedId) lands (deferred)
      // and before flushScanPublishBatch() runs.
      execFileSync('git', ['worktree', 'remove', '--force', wtAdopted], { cwd: repoPath });
      pauseOnRepo = true;
      const scanPromise = runtime.scanHost();
      await eventually(() => {
        expect(repoPaused).toBe(true);
      });

      // An intervening non-scan publish on the same repository updates the membership
      // fingerprint (without adoptedId) before the scan batch flushes.
      await wire.client.deleteWorkspace({ workspaceId: 'wt-sibling' });

      // Release the scan: flush must still poke adoptedId so its projectConfig stops staying live.
      repoGate.release?.();
      await scanPromise;

      await eventually(async () => {
        const checkLease = runtime!.projectConfigHost.acquireState(
          { workspaceId: adoptedId },
          'current'
        );
        try {
          await expect(checkLease.ready()).rejects.toThrow(
            `Workspace '${adoptedId}' was not found`
          );
        } finally {
          await checkLease.release();
        }
      });
    } finally {
      repoGate.release?.();
      await scope.dispose();
      await wire.dispose();
    }
  });

  it('skips flushScanPublishBatch after dispose without firing onRecordsChanged or masking scan errors', async () => {
    const repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    initGitRepo(repoPath);

    const wt1 = path.join(root, 'wt-1');
    const wt2 = path.join(root, 'wt-2');
    execFileSync('git', ['worktree', 'add', '-b', 'b1', wt1], { cwd: repoPath });
    execFileSync('git', ['worktree', 'add', '-b', 'b2', wt2], { cwd: repoPath });

    // Case 1: normal scan completion after dispose + DB close must not fire onRecordsChanged or throw.
    let recordsChangedAfterDispose = 0;
    let disposed = false;
    let paused = false;
    const gate: { release: (() => void) | null } = { release: null };

    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
      onRecordsChanged: () => {
        if (disposed) recordsChangedAfterDispose += 1;
      },
      createScanner: (landing, deps) =>
        new RegistryScanner(landing, {
          ...deps,
          observe: {
            full: async (workspacePath) => {
              if (workspacePath === wt2) {
                paused = true;
                await new Promise<void>((resolve) => {
                  gate.release = resolve;
                });
              }
              return null;
            },
            refs: async () => null,
          },
        }),
    });

    await runtime.createWorkspace({ workspaceId: 'repo-1', path: repoPath });
    const scanPromise = runtime.scanHost();
    await eventually(() => {
      expect(paused).toBe(true);
    });

    disposed = true;
    runtime.dispose();
    gate.release?.();
    await expect(scanPromise).resolves.toBeUndefined();
    expect(recordsChangedAfterDispose).toBe(0);
    handle.close();

    // Case 2: scan throwing after dispose + DB close must surface the scan error, not a SqliteError.
    handle = await workspaceRegistryStore.openTemp();
    let pausedErr = false;
    const errGate: { reject: ((err: Error) => void) | null } = { reject: null };

    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
      createScanner: (landing, deps) =>
        new RegistryScanner(landing, {
          ...deps,
          observe: {
            full: async (workspacePath) => {
              if (workspacePath === wt2) {
                pausedErr = true;
                await new Promise<void>((_resolve, reject) => {
                  errGate.reject = reject;
                });
              }
              return null;
            },
            refs: async () => null,
          },
        }),
    });

    await runtime.createWorkspace({ workspaceId: 'repo-1', path: repoPath });
    const failingScan = runtime.scanHost();
    await eventually(() => {
      expect(pausedErr).toBe(true);
    });

    runtime.dispose();
    handle.close();
    errGate.reject?.(new Error('scan failure before dispose'));
    await expect(failingScan).rejects.toThrow('scan failure before dispose');
    runtime = null;
  });

  it('batches config-invalid and config-unreadable notice transitions during a repository scan', async () => {
    const repoPath = path.join(root, 'repo');
    await fs.mkdir(repoPath, { recursive: true });
    initGitRepo(repoPath);

    const wt1 = path.join(root, 'wt-1');
    const wt2 = path.join(root, 'wt-2');
    execFileSync('git', ['worktree', 'add', '-b', 'b1', wt1], { cwd: repoPath });
    execFileSync('git', ['worktree', 'add', '-b', 'b2', wt2], { cwd: repoPath });

    let recordsChangedCalls = 0;
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
      onRecordsChanged: () => {
        recordsChangedCalls += 1;
      },
    });

    await runtime.createWorkspace({ workspaceId: 'repo-1', path: repoPath });
    await runtime.scanHost();

    const lease = runtime.recordsHost.acquireState(undefined, 'list');
    const source = await lease.ready();
    const updates: LiveUpdate[] = [];
    const unsubscribe = await source.subscribe((update) => updates.push(update));

    try {
      // Invalid .emdash.json in both worktrees: still one publish for the whole scan.
      await fs.writeFile(path.join(wt1, '.emdash.json'), '{not-json');
      await fs.writeFile(path.join(wt2, '.emdash.json'), '{also-not-json');
      recordsChangedCalls = 0;
      updates.length = 0;
      await runtime.scanHost();
      expect(recordsChangedCalls).toBe(1);
      expect(updates).toHaveLength(1);
      const afterInvalid = await snapshotOf(source);
      expect(
        Object.values(afterInvalid).filter((r) =>
          r.runtime?.notices.some((n) => n.id === 'config-invalid')
        )
      ).toHaveLength(2);

      // Repair both .emdash.json files: invalid -> valid also batches into one publish.
      await fs.writeFile(
        path.join(wt1, '.emdash.json'),
        JSON.stringify({ scripts: { setup: 'echo 1' } })
      );
      await fs.writeFile(
        path.join(wt2, '.emdash.json'),
        JSON.stringify({ scripts: { setup: 'echo 2' } })
      );
      recordsChangedCalls = 0;
      updates.length = 0;
      await runtime.scanHost();
      expect(recordsChangedCalls).toBe(1);
      expect(updates).toHaveLength(1);
      const afterRepair = await snapshotOf(source);
      expect(
        Object.values(afterRepair).filter((r) =>
          r.runtime?.notices.some((n) => n.id === 'config-invalid')
        )
      ).toHaveLength(0);

      // Unreadable .emdash.json (directory instead of file -> EISDIR): batches into one publish.
      await fs.rm(path.join(wt1, '.emdash.json'));
      await fs.rm(path.join(wt2, '.emdash.json'));
      await fs.mkdir(path.join(wt1, '.emdash.json'));
      await fs.mkdir(path.join(wt2, '.emdash.json'));
      recordsChangedCalls = 0;
      updates.length = 0;
      await runtime.scanHost();
      expect(recordsChangedCalls).toBe(1);
      expect(updates).toHaveLength(1);
      const afterUnreadable = await snapshotOf(source);
      expect(
        Object.values(afterUnreadable).filter((r) =>
          r.runtime?.notices.some((n) => n.id === 'config-unreadable')
        )
      ).toHaveLength(2);

      // Clear unreadable state by restoring valid files: also batches into one publish.
      await fs.rm(path.join(wt1, '.emdash.json'), { recursive: true });
      await fs.rm(path.join(wt2, '.emdash.json'), { recursive: true });
      await fs.writeFile(
        path.join(wt1, '.emdash.json'),
        JSON.stringify({ scripts: { setup: 'echo 1' } })
      );
      await fs.writeFile(
        path.join(wt2, '.emdash.json'),
        JSON.stringify({ scripts: { setup: 'echo 2' } })
      );
      recordsChangedCalls = 0;
      updates.length = 0;
      await runtime.scanHost();
      expect(recordsChangedCalls).toBe(1);
      expect(updates).toHaveLength(1);
      const afterCleared = await snapshotOf(source);
      expect(
        Object.values(afterCleared).filter((r) =>
          r.runtime?.notices.some((n) => n.id === 'config-unreadable')
        )
      ).toHaveLength(0);
    } finally {
      unsubscribe();
      await lease.release();
    }
  });
});
