import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { err, ok, type Result } from '@emdash/shared';
import type { ContractClient } from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { describe, expect, it } from 'vitest';
import { LOCAL_HOST_REF } from '#primitives/host/api';
import {
  hostFileRef,
  parseAbsolute,
  WIN32_PATH_PROFILE,
  type HostAbsolutePath,
} from '#primitives/path/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- exercises the port against the registry verb contract it provisions through (operation-log retirement §5)
import {
  workspaceRegistryContract,
  type CreateWorkspaceError,
  type CreateWorkspaceInput,
  type CreateWorktreeError,
  type CreateWorktreeInput,
  type ProjectConfigState,
  type RefreshWorkspacesInput,
  type WorkspaceRecord,
  type WorkspaceRecords,
} from '#runtimes/workspace-registry/api';
import type {
  WorkspaceCreationAdmissionContract,
  WorkspaceCreationRefusal,
} from '../../api/creation-admission';
import { createWorkspacePortFromDependency, parseNativePath } from './workspace-provisioning';

const execFile = promisify(execFileCallback);

const directory = absolute('/tmp/workspace');

const worktreeConfig = {
  kind: 'worktree' as const,
  repository: absolute('/Users/jona/repo'),
  worktreePoolPath: parsed('/Users/jona/worktrees/repo-12345678'),
  baseRemote: 'origin',
  preservePatterns: ['.env*'],
  git: {
    kind: 'create-branch' as const,
    fromBranch: { type: 'remote' as const, branch: 'main', remote: { name: 'origin', url: 'x' } },
    pushRemote: null,
  },
};

const repoHash = createHash('sha256').update('/Users/jona/repo').digest('hex').slice(0, 8);
const expectedWorktreePath = `/Users/jona/worktrees/repo-${repoHash}/emdash-abc`;
const expectedUseBranchPath = `/Users/jona/worktrees/repo-${repoHash}/feature-x`;

const testPortOptions = { verifyWorktreeOwnership: async () => ok(undefined) };

const emptyProjectConfig: ProjectConfigState = {
  workspaceId: 'test-workspace',
  repositoryId: 'test-workspace',
  resolved: {
    preservePatterns: { value: [], from: 'built-in' },
    env: { value: {}, from: 'built-in' },
    autoRunSetup: { value: true, from: 'built-in' },
    autoRunRun: { value: false, from: 'built-in' },
  },
  personalConfig: {},
  sources: {
    preservePatterns: [],
    prepare: [],
    setup: [],
    run: [],
    teardown: [],
    shellSetup: [],
  },
  legacyDesktopSettingsMigrated: true,
};

/** Admission stub recording checks; refuses when a refusal is supplied. */
function admissionStub(refusal?: WorkspaceCreationRefusal) {
  const calls: Array<{ path: string; branch: string }> = [];
  const client: ContractClient<WorkspaceCreationAdmissionContract> = {
    checkWorktreeCreation: async (input) => {
      calls.push(input);
      return refusal ? err(refusal) : ok(undefined);
    },
  };
  return { client, calls };
}

describe('createWorkspacePortFromDependency', () => {
  it('UNC worktree root parses as win32', () => {
    expect(parseNativePath('\\\\server\\share\\wt')).toMatchObject({
      root: { kind: 'unc', server: 'server', share: 'share' },
      segments: ['wt'],
    });
  });

  it('returns a directory workspace without calling the registry', async () => {
    const wire = registryWire();
    const admission = admissionStub();
    const port = createWorkspacePortFromDependency(wire.client, admission.client, testPortOptions);

    try {
      await expect(
        port.provision({
          workspace: { kind: 'directory', path: directory },
          generatedName: 'emdash-abc',
          runId: 'run-1',
          signal: new AbortController().signal,
        })
      ).resolves.toEqual(ok({ workspace: directory, branchName: null }));
      expect(wire.calls.createWorkspace).toHaveLength(0);
      expect(wire.calls.createWorktree).toHaveLength(0);
      // Nothing is created at a path or branch, so nothing is admitted either.
      expect(admission.calls).toHaveLength(0);
    } finally {
      await wire.dispose();
    }
  });

  describe('creation admission (ADR 0006)', () => {
    it('checks the compiled worktree path and branch before touching the registry', async () => {
      const wire = registryWire();
      const admission = admissionStub();
      const port = createWorkspacePortFromDependency(
        wire.client,
        admission.client,
        testPortOptions
      );

      try {
        const result = await port.provision({
          workspace: worktreeConfig,
          generatedName: 'emdash-abc',
          runId: 'run-admit',
          signal: new AbortController().signal,
        });

        expect(result.success).toBe(true);
        expect(admission.calls).toEqual([{ path: expectedWorktreePath, branch: 'emdash-abc' }]);
      } finally {
        await wire.dispose();
      }
    });

    it('refuses a tombstone-pending path or branch as the run failure, registry untouched', async () => {
      const wire = registryWire();
      const admission = admissionStub({
        type: 'workspace-tombstone-pending',
        workspaceId: 'ws-held',
        message: 'A deletion is still pending at the requested path.',
      });
      const port = createWorkspacePortFromDependency(
        wire.client,
        admission.client,
        testPortOptions
      );

      try {
        await expect(
          port.provision({
            workspace: worktreeConfig,
            generatedName: 'emdash-abc',
            runId: 'run-refused',
            signal: new AbortController().signal,
          })
        ).resolves.toEqual({
          success: false,
          error: {
            code: 'workspace-tombstone-pending',
            message: 'A deletion is still pending at the requested path.',
          },
        });
        // The refusal happens before any registry mutation — no repository
        // registration and no createWorktree.
        expect(wire.calls.createWorkspace).toHaveLength(0);
        expect(wire.calls.createWorktree).toHaveLength(0);
      } finally {
        await wire.dispose();
      }
    });

    it('keeps a deletion tombstone blocking use-branch reuse', async () => {
      const wire = registryWire({
        createWorktree: (input) => err({ type: 'path-conflict' as const, path: input.path }),
      });
      const admission = admissionStub({
        type: 'workspace-tombstone-pending',
        workspaceId: 'ws-held',
        message: 'A deletion is still pending at the requested path.',
      });
      const port = createWorkspacePortFromDependency(
        wire.client,
        admission.client,
        testPortOptions
      );

      try {
        await expect(
          port.provision({
            workspace: useBranchConfig(),
            generatedName: 'ignored',
            runId: 'run-refused-use-branch',
            signal: new AbortController().signal,
          })
        ).resolves.toEqual({
          success: false,
          error: {
            code: 'workspace-tombstone-pending',
            message: 'A deletion is still pending at the requested path.',
          },
        });
        expect(wire.calls.createWorkspace).toHaveLength(0);
        expect(wire.calls.createWorktree).toHaveLength(0);
      } finally {
        await wire.dispose();
      }
    });
  });

  it('registers the repository and awaits createWorktree with the compiled payload', async () => {
    const wire = registryWire();
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      const result = await port.provision({
        workspace: worktreeConfig,
        generatedName: 'emdash abc',
        runId: 'run-1',
        signal: new AbortController().signal,
      });

      expect(wire.calls.createWorkspace).toHaveLength(1);
      expect(wire.calls.createWorkspace[0]!.path).toBe('/Users/jona/repo');

      expect(wire.calls.createWorktree).toHaveLength(1);
      const request = wire.calls.createWorktree[0]!;
      expect(request.workspaceId).toBe('run-1');
      expect(request.repositoryId).toBe(wire.calls.createWorkspace[0]!.workspaceId);
      expect(request.branch).toBe('emdash abc');
      expect(request.baseRef).toBe('origin/main');
      expect(request.publish).toBeUndefined();
      expect(request.preservePatterns).toEqual(['.env*']);
      expect(request.path).toBe(`/Users/jona/worktrees/repo-${repoHash}/emdash-abc`);

      expect(result).toEqual(
        ok({
          workspace: hostFileRef(LOCAL_HOST_REF, parsed(request.path)),
          branchName: 'emdash abc',
        })
      );
    } finally {
      await wire.dispose();
    }
  });

  it('adopts a repository record that is already registered under another id', async () => {
    const wire = registryWire({
      createWorkspace: (input) => ok(stubRecord('repo-existing', input.path, 'repository')),
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      const result = await port.provision({
        workspace: worktreeConfig,
        generatedName: 'emdash-abc',
        runId: 'run-adopt',
        signal: new AbortController().signal,
      });

      expect(wire.calls.createWorktree[0]!.repositoryId).toBe('repo-existing');
      expect(result.success).toBe(true);
    } finally {
      await wire.dispose();
    }
  });

  it('requests a branch push when the workspace configures a push remote', async () => {
    const wire = registryWire();
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      const result = await port.provision({
        workspace: {
          ...worktreeConfig,
          git: { ...worktreeConfig.git, pushRemote: 'origin' },
        },
        generatedName: 'emdash-abc',
        runId: 'run-push',
        signal: new AbortController().signal,
      });

      expect(wire.calls.createWorktree[0]!.publish).toEqual({ remote: 'origin' });
      expect(result.success).toBe(true);
    } finally {
      await wire.dispose();
    }
  });

  it('uses the configured branch as its own base ref for use-branch workspaces', async () => {
    const wire = registryWire();
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      const result = await port.provision({
        workspace: {
          ...worktreeConfig,
          git: { kind: 'use-branch', branchName: 'feature/x' },
        },
        generatedName: 'emdash-abc',
        runId: 'run-2',
        signal: new AbortController().signal,
      });

      const request = wire.calls.createWorktree[0]!;
      expect(request.branch).toBe('feature/x');
      expect(request.baseRef).toBe('feature/x');
      expect(request.publish).toBeUndefined();
      expect(result.success).toBe(true);
    } finally {
      await wire.dispose();
    }
  });

  it('reuses an existing use-branch worktree after a path conflict', async () => {
    let createAttempts = 0;
    const existing = {
      ...stubRecord('run-reuse', expectedUseBranchPath, 'worktree'),
      parentId: 'repo-existing',
      lastCreateOutcome: { status: 'succeeded' as const, at: 1 },
      git: {
        branch: 'feature/x',
        dirty: true,
        diffStats: null,
        ahead: null,
        behind: null,
        locked: false,
        prunable: false,
        headOid: null,
        upstream: null,
        prBreadcrumb: null,
      },
    };
    const wire = registryWire({
      createWorkspace: (input) => ok(stubRecord('repo-existing', input.path, 'repository')),
      records: { [existing.id]: existing },
      createWorktree: (input) => {
        createAttempts += 1;
        return createAttempts === 1
          ? ok(existing)
          : err({ type: 'path-conflict' as const, path: input.path });
      },
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );
    const workspace = {
      ...worktreeConfig,
      git: { kind: 'use-branch' as const, branchName: 'feature/x' },
    };
    const provision = () =>
      port.provision({
        workspace,
        generatedName: 'ignored',
        runId: 'run-reuse',
        signal: new AbortController().signal,
      });

    try {
      await expect(provision()).resolves.toEqual(
        ok({ workspace: existingWorkspacePath(), branchName: 'feature/x' })
      );
      await expect(provision()).resolves.toEqual(
        ok({ workspace: existingWorkspacePath(), branchName: 'feature/x' })
      );
      expect(wire.calls.refresh).toEqual([{ workspaceId: 'run-reuse' }]);
      expect(existing.git?.dirty).toBe(true);
    } finally {
      await wire.dispose();
    }
  });

  it('retains the records member while registry refresh exceeds the linger window', async () => {
    const base = reusableRecord();
    const wire = registryWire({
      createWorkspace: (input) => ok(stubRecord('repo-existing', input.path, 'repository')),
      records: { [base.id]: base },
      createWorktree: (input) => err({ type: 'path-conflict' as const, path: input.path }),
      refresh: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 20_000));
        return ok(undefined);
      },
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );
    const resultPromise = port.provision({
      workspace: useBranchConfig(),
      generatedName: 'ignored',
      runId: base.id,
      signal: new AbortController().signal,
    });

    await expect(resultPromise).resolves.toEqual(
      ok({ workspace: existingWorkspacePath(), branchName: 'feature/x' })
    );
    await wire.dispose();
  }, 30_000);

  it('keeps create-branch path conflicts as failures', async () => {
    const wire = registryWire({
      createWorktree: (input) => err({ type: 'path-conflict' as const, path: input.path }),
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      await expect(
        port.provision({
          workspace: worktreeConfig,
          generatedName: 'emdash-abc',
          runId: 'run-create-conflict',
          signal: new AbortController().signal,
        })
      ).resolves.toEqual({
        success: false,
        error: {
          code: 'path-conflict',
          message: `Worktree path is already registered: ${expectedWorktreePath}`,
        },
      });
      expect(wire.calls.refresh).toHaveLength(0);
    } finally {
      await wire.dispose();
    }
  });

  it.each([
    {
      name: 'wrong parent repository',
      mutate: (record: WorkspaceRecord) => ({ ...record, parentId: 'another-repository' }),
      reason: "belongs to repository 'another-repository'",
    },
    {
      name: 'non-worktree record',
      mutate: (record: WorkspaceRecord) => ({
        ...record,
        kind: 'repository' as const,
        parentId: null,
      }),
      reason: "record kind is 'repository'",
    },
    {
      name: 'in-flight creation',
      mutate: (record: WorkspaceRecord) => ({
        ...record,
        runtime: {
          creation: { stage: 'add-worktree', startedAt: 1 },
          notices: [],
          lifecycle: null,
          activation: null,
        },
      }),
      reason: 'creation is still in flight',
    },
    {
      name: 'interrupted creation',
      mutate: (record: WorkspaceRecord) => ({
        ...record,
        lastCreateOutcome: { status: 'started' as const, at: 1 },
      }),
      reason: 'creation was interrupted',
    },
    {
      name: 'failed creation',
      mutate: (record: WorkspaceRecord) => ({
        ...record,
        lastCreateOutcome: { status: 'failed' as const, at: 1, stage: 'verify', message: 'broken' },
      }),
      reason: 'creation previously failed',
    },
  ])('rejects reuse for $name', ({ mutate, reason }) => {
    const base = reusableRecord();
    const wire = registryWire({
      createWorkspace: (input) => ok(stubRecord('repo-existing', input.path, 'repository')),
      records: { [base.id]: mutate(base) },
      createWorktree: (input) => err({ type: 'path-conflict' as const, path: input.path }),
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    return port
      .provision({
        workspace: useBranchConfig(),
        generatedName: 'ignored',
        runId: base.id,
        signal: new AbortController().signal,
      })
      .then((result) => {
        if (result.success) throw new Error('expected reuse to fail');
        expect(result.error).toMatchObject({ code: 'workspace_reuse_failed' });
        expect(result.error.message).toContain(expectedUseBranchPath);
        expect(result.error.message).toContain("expected state 'present' and branch 'feature/x'");
        expect(result.error.message).toContain(reason);
        return wire.dispose();
      });
  });

  it.each([
    {
      name: 'missing on disk',
      mutate: (record: WorkspaceRecord) => ({
        ...record,
        observedStatus: 'missing' as const,
        git: null,
      }),
      reason: 'not present on disk',
    },
    {
      name: 'detached HEAD',
      mutate: (record: WorkspaceRecord) => ({
        ...record,
        git: { ...record.git!, branch: null },
      }),
      reason: 'detached or checked out on another branch',
    },
    {
      name: 'manually switched branch',
      mutate: (record: WorkspaceRecord) => ({
        ...record,
        git: { ...record.git!, branch: 'feature/other' },
      }),
      reason: 'detached or checked out on another branch',
    },
  ])('rejects reuse after refresh when worktree is $name', ({ mutate, reason }) => {
    const base = reusableRecord();
    const wire = registryWire({
      createWorkspace: (input) => ok(stubRecord('repo-existing', input.path, 'repository')),
      records: { [base.id]: base },
      refreshRecords: () => ({ [base.id]: mutate(base) }),
      createWorktree: (input) => err({ type: 'path-conflict' as const, path: input.path }),
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    return port
      .provision({
        workspace: useBranchConfig(),
        generatedName: 'ignored',
        runId: base.id,
        signal: new AbortController().signal,
      })
      .then((result) => {
        if (result.success) throw new Error('expected reuse to fail');
        expect(result.error.message).toContain(expectedUseBranchPath);
        expect(result.error.message).toContain("expected state 'present' and branch 'feature/x'");
        expect(result.error.message).toContain(reason);
        return wire.dispose();
      });
  });

  it('does not create a stray record when the path disappears before refresh', async () => {
    const base = reusableRecord();
    const wire = registryWire({
      createWorkspace: (input) => ok(stubRecord('repo-existing', input.path, 'repository')),
      records: { [base.id]: base },
      refreshRecords: () => ({}),
      createWorktree: (input) => err({ type: 'path-conflict' as const, path: input.path }),
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      const result = await port.provision({
        workspace: useBranchConfig(),
        generatedName: 'ignored',
        runId: base.id,
        signal: new AbortController().signal,
      });
      if (result.success) throw new Error('expected reuse to fail');
      expect(result.error.message).toContain('no registered workspace record was found');
      expect(wire.calls.createWorkspace).toHaveLength(1);
      expect(wire.calls.refresh).toEqual([{ workspaceId: base.id }]);
    } finally {
      await wire.dispose();
    }
  });

  it('keeps a dirty existing worktree untouched while reusing it', async () => {
    const base = reusableRecord();
    base.git!.dirty = true;
    const wire = registryWire({
      createWorkspace: (input) => ok(stubRecord('repo-existing', input.path, 'repository')),
      records: { [base.id]: base },
      createWorktree: (input) => err({ type: 'path-conflict' as const, path: input.path }),
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      await expect(
        port.provision({
          workspace: useBranchConfig(),
          generatedName: 'ignored',
          runId: base.id,
          signal: new AbortController().signal,
        })
      ).resolves.toEqual(ok({ workspace: existingWorkspacePath(), branchName: 'feature/x' }));
      expect(base.git?.dirty).toBe(true);
      expect(wire.calls.createWorktree).toHaveLength(1);
    } finally {
      await wire.dispose();
    }
  });

  it('rejects reuse when on-disk ownership verification fails', async () => {
    const base = reusableRecord();
    const wire = registryWire({
      createWorkspace: (input) => ok(stubRecord('repo-existing', input.path, 'repository')),
      records: { [base.id]: base },
      createWorktree: (input) => err({ type: 'path-conflict' as const, path: input.path }),
    });
    const port = createWorkspacePortFromDependency(wire.client, admissionStub().client, {
      verifyWorktreeOwnership: async () =>
        err('directory is a standalone repository, not a linked worktree'),
    });

    try {
      const result = await port.provision({
        workspace: useBranchConfig(),
        generatedName: 'ignored',
        runId: base.id,
        signal: new AbortController().signal,
      });
      expect(result).toEqual({
        success: false,
        error: {
          code: 'workspace_reuse_failed',
          message:
            `Cannot reuse worktree '${expectedUseBranchPath}': expected state 'present' and branch ` +
            `'feature/x', actual state 'present' and branch 'feature/x'. directory is a standalone ` +
            'repository, not a linked worktree.',
        },
      });
    } finally {
      await wire.dispose();
    }
  });

  it('matches Windows records and conflict paths with different capitalization', async () => {
    const windowsConfig = {
      ...worktreeConfig,
      repository: absoluteWindows('C:\\Repos\\Main'),
      worktreePoolPath: parsedWindows('C:\\Worktrees\\placeholder'),
      git: { kind: 'use-branch' as const, branchName: 'feature/x' },
    };
    const wire = registryWire({
      createWorkspace: (input) => ok(stubRecord('repo-windows', input.path, 'repository')),
      createWorktree: (input) => {
        const recordPath = input.path.replace('\\Worktrees\\', '\\WORKTREES\\');
        const record = {
          ...stubRecord('run-windows', recordPath, 'worktree'),
          parentId: 'repo-windows',
          lastCreateOutcome: { status: 'succeeded' as const, at: 1 },
          git: { ...reusableRecord().git!, branch: 'feature/x' },
        };
        wire.setRecords({ [record.id]: record });
        return err({
          type: 'path-conflict' as const,
          path: input.path.replace('C:', 'c:').replace('\\Worktrees\\', '\\worktrees\\'),
        });
      },
    });
    const port = createWorkspacePortFromDependency(wire.client, admissionStub().client, {
      verifyWorktreeOwnership: async () => ok(undefined),
    });

    try {
      const result = await port.provision({
        workspace: windowsConfig,
        generatedName: 'ignored',
        runId: 'run-windows',
        signal: new AbortController().signal,
      });
      expect(result).toEqual(ok({ workspace: expect.anything(), branchName: 'feature/x' }));
    } finally {
      await wire.dispose();
    }
  });

  it('lands the failed stage and message on the port error', async () => {
    const wire = registryWire({
      createWorktree: () =>
        err({
          type: 'stage-failed' as const,
          stage: 'add-worktree',
          message: 'fatal: branch exists',
        }),
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      await expect(
        port.provision({
          workspace: worktreeConfig,
          generatedName: 'emdash-abc',
          runId: 'run-3',
          signal: new AbortController().signal,
        })
      ).resolves.toEqual({
        success: false,
        error: { code: 'add-worktree', message: 'fatal: branch exists' },
      });
    } finally {
      await wire.dispose();
    }
  });

  it('maps a repository registration failure to a port error', async () => {
    const wire = registryWire({
      createWorkspace: (input) => err({ type: 'path-not-found' as const, path: input.path }),
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      await expect(
        port.provision({
          workspace: worktreeConfig,
          generatedName: 'emdash-abc',
          runId: 'run-repo-missing',
          signal: new AbortController().signal,
        })
      ).resolves.toEqual({
        success: false,
        error: { code: 'path-not-found', message: 'Repository path not found: /Users/jona/repo' },
      });
      expect(wire.calls.createWorktree).toHaveLength(0);
    } finally {
      await wire.dispose();
    }
  });

  it('does not call the registry for an already-aborted run', async () => {
    const wire = registryWire();
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );
    const controller = new AbortController();
    controller.abort();

    try {
      await expect(
        port.provision({
          workspace: worktreeConfig,
          generatedName: 'emdash-abc',
          runId: 'run-4',
          signal: controller.signal,
        })
      ).resolves.toEqual({
        success: false,
        error: { code: 'cancelled', message: 'Workspace provisioning was cancelled' },
      });
      expect(wire.calls.createWorkspace).toHaveLength(0);
      expect(wire.calls.createWorktree).toHaveLength(0);
    } finally {
      await wire.dispose();
    }
  });

  it('cancels an in-flight createWorktree when the run aborts', async () => {
    const controller = new AbortController();
    let resolveHandlerAborted: () => void;
    const handlerAborted = new Promise<void>((resolve) => {
      resolveHandlerAborted = resolve;
    });
    const wire = registryWire({
      createWorktree: (_input, meta) =>
        new Promise((resolve) => {
          meta.signal?.addEventListener(
            'abort',
            () => {
              resolveHandlerAborted();
              resolve(err({ type: 'stage-failed' as const, stage: 'inspect', message: 'aborted' }));
            },
            { once: true }
          );
          controller.abort();
        }),
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );

    try {
      await expect(
        port.provision({
          workspace: worktreeConfig,
          generatedName: 'emdash-abc',
          runId: 'run-5',
          signal: controller.signal,
        })
      ).resolves.toEqual({
        success: false,
        error: { code: 'cancelled', message: 'Workspace provisioning was cancelled' },
      });
      // The cancellation must reach the RPC handler over the wire, not just stop waiting.
      await handlerAborted;
    } finally {
      await wire.dispose();
    }
  });

  it('replays a failed run with the identical create id and spec', async () => {
    let attempt = 0;
    const wire = registryWire({
      createWorktree: (input) => {
        attempt += 1;
        if (attempt === 1) {
          return err({ type: 'stage-failed' as const, stage: 'fetch', message: 'network down' });
        }
        return ok(stubRecord(input.workspaceId, input.path, 'worktree'));
      },
    });
    const port = createWorkspacePortFromDependency(
      wire.client,
      admissionStub().client,
      testPortOptions
    );
    const provision = () =>
      port.provision({
        workspace: worktreeConfig,
        generatedName: 'emdash-abc',
        runId: 'run-replay',
        signal: new AbortController().signal,
      });

    try {
      const first = await provision();
      expect(first).toEqual({
        success: false,
        error: { code: 'fetch', message: 'network down' },
      });

      const second = await provision();
      expect(second.success).toBe(true);

      // Replay safety: the same run id resubmits the same record id with an identical
      // spec, so the verb's replay semantics (no-op or re-execute) apply instead of a
      // duplicate creation.
      expect(wire.calls.createWorktree).toHaveLength(2);
      expect(wire.calls.createWorktree[1]).toEqual(wire.calls.createWorktree[0]);
      expect(wire.calls.createWorktree[0]!.workspaceId).toBe('run-replay');
      expect(wire.calls.createWorktree[0]!.path).toBe(expectedWorktreePath);
    } finally {
      await wire.dispose();
    }
  });
});

describe('default worktree ownership verifier', () => {
  it('accepts a linked worktree owned by the registered repository', async () => {
    const fixture = await createGitFixture();
    try {
      await addLinkedWorktree(fixture.repositoryPath, fixture.worktreePath, fixture.branch);
      const result = await provisionRealFixture(fixture);
      expect(result.success).toBe(true);
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it('rejects a standalone clone on the expected branch', async () => {
    const fixture = await createGitFixture();
    try {
      await runGit(fixture.repositoryPath, [
        'clone',
        '--branch',
        fixture.branch,
        fixture.repositoryPath,
        fixture.worktreePath,
      ]);
      const result = await provisionRealFixture(fixture);
      expect(result).toMatchObject({
        success: false,
        error: { code: 'workspace_reuse_failed' },
      });
      if (!result.success) expect(result.error.message).toContain('standalone repository');
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it('rejects a linked worktree owned by a different repository', async () => {
    const fixture = await createGitFixture();
    const otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'emdash-automation-other-'));
    try {
      const otherRepositoryPath = path.join(otherRoot, 'repo');
      await initializeRepository(otherRepositoryPath, fixture.branch);
      await addLinkedWorktree(otherRepositoryPath, fixture.worktreePath, fixture.branch);
      const result = await provisionRealFixture(fixture);
      expect(result).toMatchObject({
        success: false,
        error: { code: 'workspace_reuse_failed' },
      });
      if (!result.success) expect(result.error.message).toContain('different repository');
    } finally {
      await fs.rm(fixture.root, { recursive: true, force: true });
      await fs.rm(otherRoot, { recursive: true, force: true });
    }
  });
});

type GitFixture = {
  root: string;
  repositoryPath: string;
  worktreePath: string;
  config: ReturnType<typeof realUseBranchConfig>;
  branch: string;
};

function realUseBranchConfig(repositoryPath: string, worktreePoolPath: HostAbsolutePath) {
  return {
    ...worktreeConfig,
    repository: absolute(repositoryPath),
    worktreePoolPath,
    git: { kind: 'use-branch' as const, branchName: 'feature/x' },
  };
}

async function createGitFixture(): Promise<GitFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emdash-automation-owner-'));
  const repositoryPath = path.join(root, 'repo');
  const worktreeRoot = path.join(root, 'worktrees');
  const branch = 'feature/x';
  await fs.mkdir(worktreeRoot, { recursive: true });
  await initializeRepository(repositoryPath, branch);
  const worktreePoolPath = parsed(path.join(worktreeRoot, 'placeholder'));
  const config = realUseBranchConfig(repositoryPath, worktreePoolPath);
  const repositoryHash = createHash('sha256').update(repositoryPath).digest('hex').slice(0, 8);
  const worktreePath = path.join(worktreeRoot, `repo-${repositoryHash}`, 'feature-x');
  return { root, repositoryPath, worktreePath, config, branch };
}

async function initializeRepository(repositoryPath: string, branch: string): Promise<void> {
  await fs.mkdir(repositoryPath, { recursive: true });
  await runGit(repositoryPath, ['init', '-b', 'main']);
  await runGit(repositoryPath, ['config', 'user.email', 'emdash-tests@example.invalid']);
  await runGit(repositoryPath, ['config', 'user.name', 'Emdash Tests']);
  await fs.writeFile(path.join(repositoryPath, 'README.md'), 'fixture\n');
  await runGit(repositoryPath, ['add', 'README.md']);
  await runGit(repositoryPath, ['commit', '-m', 'fixture']);
  await runGit(repositoryPath, ['branch', branch]);
}

async function addLinkedWorktree(
  repositoryPath: string,
  worktreePath: string,
  branch: string
): Promise<void> {
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  await runGit(repositoryPath, ['worktree', 'add', worktreePath, branch]);
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  await execFile('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
}

async function provisionRealFixture(fixture: GitFixture) {
  const record = {
    ...stubRecord('run-real', fixture.worktreePath, 'worktree'),
    parentId: 'repo-real',
    lastCreateOutcome: { status: 'succeeded' as const, at: 1 },
    git: { ...reusableRecord().git!, branch: fixture.branch },
  };
  const wire = registryWire({
    createWorkspace: (input) => ok(stubRecord('repo-real', input.path, 'repository')),
    records: { [record.id]: record },
    createWorktree: (input) => err({ type: 'path-conflict' as const, path: input.path }),
  });
  const port = createWorkspacePortFromDependency(wire.client, admissionStub().client);
  try {
    return await port.provision({
      workspace: fixture.config,
      generatedName: 'ignored',
      runId: record.id,
      signal: new AbortController().signal,
    });
  } finally {
    await wire.dispose();
  }
}

function absolute(input: string) {
  return hostFileRef(LOCAL_HOST_REF, parsed(input));
}

function absoluteWindows(input: string) {
  return hostFileRef(LOCAL_HOST_REF, parsedWindows(input));
}

function parsedWindows(input: string) {
  const result = parseAbsolute(input, { profile: WIN32_PATH_PROFILE });
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

function parsed(input: string) {
  const result = parseAbsolute(input);
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

function stubRecord(id: string, path: string, kind: 'repository' | 'worktree'): WorkspaceRecord {
  return {
    id,
    kind,
    path,
    parentId: null,
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lifecycle: null,
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 0,
    updatedAt: 0,
    lastObservedAt: 0,
    config: null,
    runtime: null,
  };
}

function existingWorkspacePath() {
  return hostFileRef(LOCAL_HOST_REF, parsed(expectedUseBranchPath));
}

function useBranchConfig() {
  return {
    ...worktreeConfig,
    git: { kind: 'use-branch' as const, branchName: 'feature/x' },
  };
}

function reusableRecord(): WorkspaceRecord {
  return {
    ...stubRecord('run-reuse', expectedUseBranchPath, 'worktree'),
    parentId: 'repo-existing',
    lastCreateOutcome: { status: 'succeeded', at: 1 },
    git: {
      branch: 'feature/x',
      dirty: false,
      diffStats: null,
      ahead: null,
      behind: null,
      locked: false,
      prunable: false,
      headOid: null,
      upstream: null,
      prBreadcrumb: null,
    },
  };
}

function registryWire(
  options: {
    createWorkspace?: (
      input: CreateWorkspaceInput
    ) => Result<WorkspaceRecord, CreateWorkspaceError>;
    records?: WorkspaceRecords;
    refreshRecords?: (input: RefreshWorkspacesInput) => WorkspaceRecords;
    refresh?: (
      input: RefreshWorkspacesInput
    ) =>
      | Result<void, { type: 'workspace-not-found'; workspaceId: string }>
      | Promise<Result<void, { type: 'workspace-not-found'; workspaceId: string }>>;
    createWorktree?: (
      input: CreateWorktreeInput,
      meta: { signal?: AbortSignal }
    ) =>
      | Result<WorkspaceRecord, CreateWorktreeError>
      | Promise<Result<WorkspaceRecord, CreateWorktreeError>>;
  } = {}
) {
  const calls: {
    createWorkspace: CreateWorkspaceInput[];
    createWorktree: CreateWorktreeInput[];
    refresh: RefreshWorkspacesInput[];
  } = { createWorkspace: [], createWorktree: [], refresh: [] };
  const recordCell = cell<WorkspaceRecords>(options.records ?? {}, { name: 'test-records' });
  // Mirrors canonical registration: the first id owns the path and every later
  // registration receives that same record as ordinary success.
  const byPath = new Map<string, WorkspaceRecord>();

  const wire = createTestWire(workspaceRegistryContract, {
    records: expose(workspaceRegistryContract.records, {
      list: () => recordCell,
    }),
    projectConfig: expose(workspaceRegistryContract.projectConfig, {
      current: () => cell(emptyProjectConfig, { name: 'test-project-config' }),
    }),
    createWorkspace: async (input) => {
      calls.createWorkspace.push(input);
      if (options.createWorkspace) return options.createWorkspace(input);
      const existing = byPath.get(input.path);
      const record = existing ?? stubRecord(input.workspaceId, input.path, 'repository');
      byPath.set(input.path, record);
      return ok(record);
    },
    createWorktree: async (input, meta) => {
      calls.createWorktree.push(input);
      if (options.createWorktree) return await options.createWorktree(input, meta);
      return ok(stubRecord(input.workspaceId, input.path, 'worktree'));
    },
    activateWorkspace: async () => {
      throw new Error('unused');
    },
    deactivateWorkspace: async () => {
      throw new Error('unused');
    },
    deleteWorkspace: async () => {
      throw new Error('unused');
    },
    deleteWorktree: async () => {
      throw new Error('unused');
    },
    refresh: async (input) => {
      calls.refresh.push(input);
      if (options.refreshRecords) recordCell.set(options.refreshRecords(input));
      return options.refresh?.(input) ?? ok(undefined);
    },
  });

  return { ...wire, calls, setRecords: (next: WorkspaceRecords) => recordCell.set(next) };
}
