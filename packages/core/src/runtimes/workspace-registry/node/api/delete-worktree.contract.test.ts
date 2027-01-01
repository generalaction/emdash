import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManualClock } from '@emdash/shared/testing';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- contract tests wire a real scripts runtime behind the registry, mirroring host composition (activation-scripts-via-terminals spec)
import { scriptsContract } from '#runtimes/scripts/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { createScriptsController } from '#runtimes/scripts/node/api/controller';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { ScriptsRuntime } from '#runtimes/scripts/node/runtime';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { ChildProcessPtySpawner } from '#runtimes/scripts/node/script-test-support';
import { workspaceRegistryContract } from '#runtimes/workspace-registry/api';
import {
  workspaceRegistryStore,
  type WorkspaceRegistryDb,
} from '#runtimes/workspace-registry/node/persistence/store';
import { WorkspaceRegistryRuntime } from '#runtimes/workspace-registry/node/runtime';
import { approveCurrentTeamConfig } from '#runtimes/workspace-registry/node/team-config-test-support';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';
import {
  git,
  makeRepo,
  readRecords,
  readScriptOutput,
  TEST_USER_ENV,
} from '../registry-test-support';
import { createWorkspaceRegistryController } from './controller';

// Contract-seam tests for deleteWorktree (ADR 0005): one call that deactivates
// (sessions + teardown), force-removes the artifact, optionally deletes the branch, and
// unregisters — with no host-side dirty/unpushed refusals, and idempotent on absent ids.

describe('workspace registry deleteWorktree', () => {
  let root: string;
  let handle: TempStoreHandle<WorkspaceRegistryDb>;
  let clock: ManualClock;
  let scriptsRuntime: ScriptsRuntime;
  let scriptsWire: TestWire<typeof scriptsContract>;
  let runtime: WorkspaceRegistryRuntime;
  let wire: TestWire<typeof workspaceRegistryContract>;
  let killedPaths: string[];

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-delete-')));
    handle = await workspaceRegistryStore.openTemp();
    clock = new ManualClock(10_000);
    killedPaths = [];
    scriptsRuntime = new ScriptsRuntime({
      spawner: new ChildProcessPtySpawner(),
      userEnv: async () => TEST_USER_ENV,
    });
    scriptsWire = createTestWire(scriptsContract, createScriptsController(scriptsRuntime));
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock,
      killSessions: async (workspacePath) => {
        killedPaths.push(workspacePath);
      },
      scripts: scriptsWire.client,
    });
    wire = createTestWire(workspaceRegistryContract, createWorkspaceRegistryController(runtime));
  });

  afterEach(async () => {
    wire.dispose();
    runtime.dispose();
    scriptsWire.dispose();
    scriptsRuntime.dispose();
    handle.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function listRecords() {
    return readRecords(wire.client);
  }

  async function createWorktree(repositoryId: string, name: string) {
    const result = await wire.client.createWorktree({
      workspaceId: `wt-${name}`,
      repositoryId,
      branch: `branch-${name}`,
      baseRef: 'main',
      path: path.join(root, name),
      preservePatterns: [],
    });
    if (!result.success) throw new Error(`createWorktree failed: ${JSON.stringify(result.error)}`);
    return result.data;
  }

  it('deleting an active worktree kills sessions, runs teardown, removes the artifact, and drops the record', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ scripts: { teardown: 'echo teardown >> ../teardown-log' } })
    );
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await approveCurrentTeamConfig(wire.client, 'ws-repo');
    const worktree = await createWorktree('ws-repo', 'active');
    const activated = await wire.client.activateWorkspace({ workspaceId: 'wt-active' });
    expect(activated.success).toBe(true);

    const deleted = await wire.client.deleteWorktree({
      workspaceId: 'wt-active',
      deleteBranch: false,
    });
    expect(deleted).toEqual({ success: true, data: undefined });

    expect(killedPaths).toContain(worktree.path);
    await expect(readScriptOutput(path.join(root, 'teardown-log'))).resolves.toBe('teardown\n');
    await expect(fs.stat(worktree.path)).rejects.toThrow();
    expect(git(repoPath, 'worktree', 'list')).not.toContain('active');
    expect((await listRecords())['wt-active']).toBeUndefined();
  });

  it('countBranchOnlyCommits counts what deleting the worktree branches together loses', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const first = await createWorktree('ws-repo', 'first');
    const second = await createWorktree('ws-repo', 'second');
    git(first.path, 'commit', '--allow-empty', '-m', 'unpushed');
    git(second.path, 'reset', '--hard', 'branch-first');

    await expect(
      wire.client.countBranchOnlyCommits({
        workspaces: [{ workspaceId: 'wt-first', branch: 'branch-first' }],
      })
    ).resolves.toEqual({ commits: 0, workspaceIds: [] });
    await expect(
      wire.client.countBranchOnlyCommits({
        workspaces: [
          { workspaceId: 'wt-first', branch: 'main' },
          { workspaceId: 'wt-second', branch: 'branch-second' },
          { workspaceId: 'wt-absent', branch: 'branch-absent' },
        ],
      })
    ).resolves.toEqual({ commits: 1, workspaceIds: ['wt-first', 'wt-second'] });
  });

  it('deleteBranch decides whether the branch goes with its worktree', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await createWorktree('ws-repo', 'keep');
    await createWorktree('ws-repo', 'drop');

    expect(
      await wire.client.deleteWorktree({ workspaceId: 'wt-keep', deleteBranch: false })
    ).toMatchObject({
      success: true,
    });
    expect(
      await wire.client.deleteWorktree({ workspaceId: 'wt-drop', deleteBranch: true })
    ).toMatchObject({
      success: true,
    });

    const branches = git(repoPath, 'branch', '--list');
    expect(branches).toContain('branch-keep');
    expect(branches).not.toContain('branch-drop');
  });

  it('deletes the branch it created, never the one checked out there now', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const worktree = await createWorktree('ws-repo', 'switched');
    git(repoPath, 'branch', 'precious');
    git(worktree.path, 'checkout', 'precious');
    git(worktree.path, 'commit', '--allow-empty', '-m', 'work to keep');
    const precious = git(repoPath, 'rev-parse', 'precious');
    // The observed branch follows the checkout; it must not be used either.
    await wire.client.refresh({ workspaceId: worktree.id });

    expect(
      await wire.client.deleteWorktree({ workspaceId: worktree.id, deleteBranch: true })
    ).toEqual({ success: true, data: undefined });
    expect(git(repoPath, 'rev-parse', 'precious')).toBe(precious);
    expect(git(repoPath, 'branch', '--list', 'branch-switched')).toBe('');
  });

  it('keeps the created branch when another worktree has it checked out', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const worktree = await createWorktree('ws-repo', 'moved');
    git(worktree.path, 'checkout', '--detach');
    git(repoPath, 'worktree', 'add', path.join(root, 'elsewhere'), 'branch-moved');

    expect(
      await wire.client.deleteWorktree({ workspaceId: worktree.id, deleteBranch: true })
    ).toEqual({ success: true, data: undefined });
    expect(git(repoPath, 'branch', '--list', 'branch-moved')).toContain('branch-moved');
    expect((await listRecords())[worktree.id]).toBeUndefined();
  });

  it('a record without its creation deletes only the branch the caller names', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    for (const name of ['unnamed', 'named']) {
      const at = path.join(root, name);
      git(repoPath, 'worktree', 'add', '-b', name, at, 'main');
      await wire.client.createWorkspace({ workspaceId: `ws-${name}`, path: at });
    }

    for (const input of [
      { workspaceId: 'ws-unnamed', deleteBranch: true },
      { workspaceId: 'ws-named', deleteBranch: true, branch: 'named' },
    ]) {
      expect((await wire.client.deleteWorktree(input)).success).toBe(true);
    }
    expect(git(repoPath, 'branch', '--list', 'unnamed')).toContain('unnamed');
    expect(git(repoPath, 'branch', '--list', 'named')).toBe('');
  });

  it('refuses a path replaced by a link to a sibling worktree, before teardown', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ scripts: { teardown: 'echo teardown >> ../teardown-log' } })
    );
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await approveCurrentTeamConfig(wire.client, 'ws-repo');
    const replaced = await createWorktree('ws-repo', 'replaced');
    const sibling = await createWorktree('ws-repo', 'sibling');
    await fs.writeFile(path.join(sibling.path, 'unsaved.txt'), 'keep');
    await fs.rm(replaced.path, { recursive: true });
    await fs.symlink(sibling.path, replaced.path, 'junction');

    expect(
      await wire.client.deleteWorktree({ workspaceId: replaced.id, deleteBranch: true })
    ).toMatchObject({
      success: false,
      error: { stage: 'remove', class: 'terminal', message: expect.stringContaining('a link') },
    });
    expect(await fs.readFile(path.join(sibling.path, 'unsaved.txt'), 'utf8')).toBe('keep');
    await expect(fs.stat(path.join(root, 'teardown-log'))).rejects.toThrow();

    await fs.unlink(replaced.path);
    expect(
      await wire.client.deleteWorktree({ workspaceId: replaced.id, deleteBranch: true })
    ).toEqual({ success: true, data: undefined });
    expect(await fs.readFile(path.join(sibling.path, 'unsaved.txt'), 'utf8')).toBe('keep');
  });

  it('a branch that is already gone satisfies deleteBranch', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const worktree = await createWorktree('ws-repo', 'gone');
    git(repoPath, 'worktree', 'remove', '--force', worktree.path);
    git(repoPath, 'branch', '-D', 'branch-gone');

    expect(
      await wire.client.deleteWorktree({ workspaceId: 'wt-gone', deleteBranch: true })
    ).toEqual({ success: true, data: undefined });
  });

  it('dirty and unpushed worktrees delete without refusal', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const worktree = await createWorktree('ws-repo', 'dirty');
    await fs.writeFile(path.join(worktree.path, 'untracked.txt'), 'dirty');
    await fs.writeFile(path.join(worktree.path, 'committed.txt'), 'unpushed');
    git(worktree.path, 'add', 'committed.txt');
    git(worktree.path, 'commit', '-m', 'unpushed work');

    const deleted = await wire.client.deleteWorktree({
      workspaceId: 'wt-dirty',
      deleteBranch: true,
    });
    expect(deleted).toEqual({ success: true, data: undefined });
    await expect(fs.stat(worktree.path)).rejects.toThrow();
  });

  it('absent ids and repeated deletes succeed; non-worktree records get the typed error', async () => {
    expect(
      await wire.client.deleteWorktree({ workspaceId: 'wt-never', deleteBranch: false })
    ).toEqual({
      success: true,
      data: undefined,
    });

    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await createWorktree('ws-repo', 'twice');
    expect(
      await wire.client.deleteWorktree({ workspaceId: 'wt-twice', deleteBranch: false })
    ).toMatchObject({ success: true });
    expect(
      await wire.client.deleteWorktree({ workspaceId: 'wt-twice', deleteBranch: false })
    ).toEqual({
      success: true,
      data: undefined,
    });

    expect(
      await wire.client.deleteWorktree({ workspaceId: 'ws-repo', deleteBranch: false })
    ).toEqual({
      success: false,
      error: { type: 'not-a-worktree', workspaceId: 'ws-repo' },
    });

    const directoryPath = path.join(root, 'plain');
    await fs.mkdir(directoryPath);
    await wire.client.createWorkspace({ workspaceId: 'ws-plain', path: directoryPath });
    expect(
      await wire.client.deleteWorktree({ workspaceId: 'ws-plain', deleteBranch: false })
    ).toEqual({
      success: false,
      error: { type: 'not-a-worktree', workspaceId: 'ws-plain' },
    });
  });

  /** Simulated daemon restart: a fresh runtime over the same durable store. */
  function rebuildRuntime() {
    wire.dispose();
    runtime.dispose();
    scriptsWire.dispose();
    scriptsRuntime.dispose();
    scriptsRuntime = new ScriptsRuntime({
      spawner: new ChildProcessPtySpawner(),
      userEnv: async () => TEST_USER_ENV,
    });
    scriptsWire = createTestWire(scriptsContract, createScriptsController(scriptsRuntime));
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock,
      scripts: scriptsWire.client,
    });
    wire = createTestWire(workspaceRegistryContract, createWorkspaceRegistryController(runtime));
  }

  it.each(['delete', 'deactivate-then-delete', 'never-activated'])(
    '%s runs teardown without an in-memory activation',
    async (action) => {
      const repoPath = await makeRepo(root, 'repo');
      await fs.writeFile(
        path.join(repoPath, '.emdash.json'),
        JSON.stringify({
          scripts: { teardown: 'echo teardown >> ../teardown-log' },
        })
      );
      await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
      await approveCurrentTeamConfig(wire.client, 'ws-repo');
      const worktree = await createWorktree('ws-repo', 'cold');
      if (action !== 'never-activated') {
        expect((await wire.client.activateWorkspace({ workspaceId: 'wt-cold' })).success).toBe(
          true
        );
      }
      rebuildRuntime();
      if (action === 'deactivate-then-delete') {
        expect((await wire.client.deactivateWorkspace({ workspaceId: 'wt-cold' })).success).toBe(
          true
        );
        await expect(readScriptOutput(path.join(root, 'teardown-log'))).resolves.toBe('teardown\n');
        rebuildRuntime();
      }
      expect(
        await wire.client.deleteWorktree({ workspaceId: 'wt-cold', deleteBranch: false })
      ).toEqual({
        success: true,
        data: undefined,
      });
      await expect(fs.stat(worktree.path)).rejects.toThrow();
      await expect(readScriptOutput(path.join(root, 'teardown-log'))).resolves.toBe('teardown\n');
    }
  );

  it('a failed teardown after restart is durable and a removal retry proceeds without rerunning it', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ scripts: { teardown: 'echo attempted >> ../teardown-log && exit 9' } })
    );
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await approveCurrentTeamConfig(wire.client, 'ws-repo');
    const worktree = await createWorktree('ws-repo', 'cold-failure');
    await wire.client.activateWorkspace({ workspaceId: worktree.id });
    rebuildRuntime();
    expect(
      await wire.client.deleteWorktree({ workspaceId: worktree.id, deleteBranch: false })
    ).toMatchObject({
      success: false,
      error: { type: 'remove-failed', stage: 'teardown' },
    });
    await expect(fs.stat(worktree.path)).resolves.toBeDefined();
    rebuildRuntime();
    expect(
      (await wire.client.deleteWorktree({ workspaceId: worktree.id, deleteBranch: false })).success
    ).toBe(true);
    await expect(readScriptOutput(path.join(root, 'teardown-log'))).resolves.toBe('attempted\n');
  });

  it('removes an already vanished worktree without trying to run a script there', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ scripts: { teardown: 'exit 9' } })
    );
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await approveCurrentTeamConfig(wire.client, 'ws-repo');
    const worktree = await createWorktree('ws-repo', 'vanished');
    await wire.client.refresh({ workspaceId: worktree.id });
    await wire.client.activateWorkspace({ workspaceId: worktree.id });
    await fs.rm(worktree.path, { recursive: true, force: true });
    expect(
      (await wire.client.deleteWorktree({ workspaceId: worktree.id, deleteBranch: false })).success
    ).toBe(true);
  });

  it('a failed removal records stage, class, and message durably; the trace survives a restart', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await createWorktree('ws-repo', 'stuck');
    // The owning repository vanishes while the worktree directory remains: removal has
    // no repository to prune from and cannot converge without user intervention.
    await fs.rm(repoPath, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });

    await clock.advanceBy(2_000);
    const deleted = await wire.client.deleteWorktree({
      workspaceId: 'wt-stuck',
      deleteBranch: false,
    });
    if (deleted.success) throw new Error('expected the delete to fail');
    expect(deleted.error.type).toBe('remove-failed');

    const record = (await listRecords())['wt-stuck'];
    expect(record?.lastRemovalAttempt).toEqual({
      stage: 'remove',
      class: 'terminal',
      message: expect.stringContaining('Cannot resolve the owning repository'),
      at: 12_000,
    });
    // The RPC return is loop control only: it carries the record's own host-decided
    // stage/class facts (the sweep's classifier input) and nothing the record does not.
    expect(deleted.error).toEqual({
      type: 'remove-failed',
      stage: 'remove',
      class: 'terminal',
      message: record?.lastRemovalAttempt?.message,
    });

    rebuildRuntime();
    expect((await listRecords())['wt-stuck']?.lastRemovalAttempt).toEqual({
      stage: 'remove',
      class: 'terminal',
      message: expect.stringContaining('Cannot resolve the owning repository'),
      at: 12_000,
    });
  });

  it('a retry finishes a removal git left half done; a registered worktree is refused', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const created = await createWorktree('ws-repo', 'half');
    const registeredPath = path.join(root, 'registered');
    git(repoPath, 'worktree', 'add', '-b', 'registered', registeredPath, 'main');
    await wire.client.createWorkspace({ workspaceId: 'ws-registered', path: registeredPath });
    // What a failed `git worktree remove --force` leaves: the admin entry is gone, the
    // directory (with its .git file) stays.
    for (const name of ['half', 'registered']) {
      await fs.rm(path.join(repoPath, '.git', 'worktrees', name), { recursive: true });
    }

    const retried = await wire.client.deleteWorktree({
      workspaceId: 'wt-half',
      deleteBranch: true,
    });
    expect(retried).toEqual({ success: true, data: undefined });
    await expect(fs.stat(created.path)).rejects.toThrow();
    expect(git(repoPath, 'branch', '--list', 'branch-half')).toBe('');
    expect((await listRecords())['wt-half']).toBeUndefined();

    // Not created by the registry: never removed by this path.
    const refused = await wire.client.deleteWorktree({
      workspaceId: 'ws-registered',
      deleteBranch: false,
    });
    expect(refused).toMatchObject({ success: false, error: { class: 'terminal' } });
    await expect(fs.stat(path.join(registeredPath, 'README.md'))).resolves.toBeDefined();
  });

  it('a failing teardown fails the delete at the teardown stage; the artifact stays; the retry converges', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ scripts: { teardown: 'echo torn down >&2 && exit 9' } })
    );
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await approveCurrentTeamConfig(wire.client, 'ws-repo');
    const worktree = await createWorktree('ws-repo', 'torn');
    expect((await wire.client.activateWorkspace({ workspaceId: 'wt-torn' })).success).toBe(true);

    const deleted = await wire.client.deleteWorktree({
      workspaceId: 'wt-torn',
      deleteBranch: false,
    });
    expect(deleted).toMatchObject({ success: false, error: { type: 'remove-failed' } });

    // Teardown failed, so nothing was removed and the record stays registered.
    await expect(fs.stat(worktree.path)).resolves.toBeDefined();
    expect((await listRecords())['wt-torn']?.lastRemovalAttempt).toMatchObject({
      stage: 'teardown',
      class: 'transient',
      message: expect.any(String),
    });

    // Teardown runs at most once per activation: the retry proceeds past it.
    const retried = await wire.client.deleteWorktree({
      workspaceId: 'wt-torn',
      deleteBranch: false,
    });
    expect(retried).toEqual({ success: true, data: undefined });
    await expect(fs.stat(worktree.path)).rejects.toThrow();
    expect((await listRecords())['wt-torn']).toBeUndefined();
  });

  it('deleteWorkspace records a failing teardown as a removal attempt and stays retryable', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ scripts: { teardown: 'exit 3' } })
    );
    await wire.client.refresh({ workspaceId: 'ws-repo' });
    await approveCurrentTeamConfig(wire.client, 'ws-repo');
    expect((await wire.client.activateWorkspace({ workspaceId: 'ws-repo' })).success).toBe(true);

    const deleted = await wire.client.deleteWorkspace({ workspaceId: 'ws-repo' });
    expect(deleted).toMatchObject({ success: false, error: { type: 'remove-failed' } });
    expect((await listRecords())['ws-repo']?.lastRemovalAttempt).toMatchObject({
      stage: 'teardown',
      class: 'transient',
    });

    const retried = await wire.client.deleteWorkspace({ workspaceId: 'ws-repo' });
    expect(retried).toEqual({ success: true, data: undefined });
    // Unregister never touches the artifact.
    await expect(fs.stat(repoPath)).resolves.toBeDefined();
    expect((await listRecords())['ws-repo']).toBeUndefined();
  });

  it('deleteWorkspace deactivates before unregistering and still never touches disk', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ scripts: { teardown: 'echo teardown >> ../repo-teardown-log' } })
    );
    await wire.client.refresh({ workspaceId: 'ws-repo' });
    await approveCurrentTeamConfig(wire.client, 'ws-repo');
    const activated = await wire.client.activateWorkspace({ workspaceId: 'ws-repo' });
    expect(activated.success).toBe(true);

    const deleted = await wire.client.deleteWorkspace({ workspaceId: 'ws-repo' });
    expect(deleted).toEqual({ success: true, data: undefined });

    expect(killedPaths).toContain(repoPath);
    await expect(readScriptOutput(path.join(root, 'repo-teardown-log'))).resolves.toBe(
      'teardown\n'
    );
    // Unregister never touches the artifact.
    await expect(fs.stat(repoPath)).resolves.toBeDefined();
    expect((await listRecords())['ws-repo']).toBeUndefined();
  });
});
