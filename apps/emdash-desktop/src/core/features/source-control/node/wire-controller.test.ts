import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { err, ok } from '@emdash/shared';
import { createLiveJobReplicaCache } from '@emdash/wire/live';
import type { LiveSource } from '@emdash/wire/rpc';
import { encodeTopic, WireError } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import { describe, expect, it, vi } from 'vitest';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { sourceControlContract } from '../api';
import {
  sourceControlGitRuntimeContract as gitContract,
  type SourceControlRuntimeResolveError as RuntimeResolveError,
} from '../api/runtime-adapter';
import {
  createSourceControlWireController,
  decidePushRemote,
  pinnedPushRemotePatch,
} from './wire-controller';

const projectIdentity = {
  projectId: 'project-1',
  workspaceId: 'repository-workspace-1',
  host: LOCAL_HOST_REF,
  path: '/repo',
} as const;

const checkoutIdentity = {
  projectId: 'project-1',
  workspaceId: 'workspace-1',
  host: LOCAL_HOST_REF,
  path: '/repo/worktree',
} as const;

function attachedProjects(project: unknown) {
  return { requireAttached: vi.fn(() => ok(project as never)) };
}

describe('createSourceControlWireController', () => {
  it('resolves repository ids and clients for attached state', async () => {
    const source = liveSource({ kind: 'ready', branches: [], tags: [], remoteHeads: [] });
    const state = vi.fn(() => ({ asLiveSource: () => source }));
    const client = vi.fn();
    const resolveProject = vi.fn(async () => projectIdentity);
    const projects = attachedProjects({
      git: { repository: { model: { state } } },
      repository: { repository: hostPathFromNative(projectIdentity.path) },
    });
    const controller = createSourceControlWireController({
      runtimes: { client } as never,
      workspaceIdentity: {
        resolve: vi.fn(async () => checkoutIdentity),
        resolveProject,
      },
      projects,
      mintOperationCredentials: vi.fn(async () => undefined),
    });

    expect(client).not.toHaveBeenCalled();
    const topic = encodeTopic(sourceControlContract.repository.model.states.refs.id, {
      projectId: projectIdentity.projectId,
    });
    const lease = controller.acquireLive(topic);
    await expect(lease?.ready()).resolves.toBe(source);

    expect(projects.requireAttached).toHaveBeenCalledWith(projectIdentity.projectId);
    expect(resolveProject).not.toHaveBeenCalled();
    expect(client).not.toHaveBeenCalled();
    expect(state).toHaveBeenCalledWith(
      { repository: hostPathFromNative(projectIdentity.path) },
      'refs'
    );

    await lease?.release();
  });

  it('resolves a runtime client for each checkout procedure call', async () => {
    const getLog = vi.fn(async () => ok({ commits: [], totalCount: 0 }));
    const client = vi.fn(async () => ok({ git: { checkout: { getLog } } }));
    const resolve = vi.fn(async () => checkoutIdentity);
    const controller = createSourceControlWireController({
      runtimes: { client } as never,
      workspaceIdentity: { resolve, resolveProject: vi.fn(async () => projectIdentity) },
      projects: attachedProjects({}),
      mintOperationCredentials: vi.fn(async () => undefined),
    });

    await controller.call('checkout.getLog', { workspaceId: checkoutIdentity.workspaceId });
    await controller.call('checkout.getLog', { workspaceId: checkoutIdentity.workspaceId });

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(client).toHaveBeenCalledTimes(2);
    expect(getLog).toHaveBeenCalledWith(
      { checkout: hostPathFromNative(checkoutIdentity.path) },
      {}
    );
  });

  it('translates mutation selectors and cursors back to project identities', async () => {
    const mutate = vi.fn(async (name, envelope) =>
      ok({
        data:
          name === 'addRemote'
            ? { remoteAdded: true as const, remoteListRefreshed: true }
            : undefined,
        cursors: [
          {
            model: gitContract.repository.model.states.remotes.id,
            key: envelope.key,
            cursor: { generation: 1, sequence: 2 },
          },
        ],
      })
    );
    const controller = createSourceControlWireController({
      runtimes: {
        client: async () =>
          ok({ git: { repository: { model: { def: gitContract.repository.model, mutate } } } }),
      } as never,
      workspaceIdentity: {
        resolve: vi.fn(async () => checkoutIdentity),
        resolveProject: vi.fn(async () => projectIdentity),
      },
      projects: attachedProjects({
        git: {
          repository: {
            model: { def: gitContract.repository.model, mutate },
          },
        },
        repository: { repository: hostPathFromNative(projectIdentity.path) },
      }),
      mintOperationCredentials: vi.fn(async () => undefined),
    });
    const key = { projectId: projectIdentity.projectId };

    const result = await controller.call('repository.model.addRemote', {
      key,
      input: { name: 'upstream', url: 'git@example.com:org/repo.git' },
      mutationId: 'mutation-1',
    });

    expect(mutate).toHaveBeenCalledWith(
      'addRemote',
      {
        key: { repository: hostPathFromNative(projectIdentity.path) },
        input: { name: 'upstream', url: 'git@example.com:org/repo.git' },
        mutationId: 'mutation-1',
      },
      {}
    );
    expect(result).toEqual(
      ok({
        data: { remoteAdded: true, remoteListRefreshed: true },
        cursors: [
          {
            model: sourceControlContract.repository.model.states.remotes.id,
            key,
            cursor: { generation: 1, sequence: 2 },
          },
        ],
      })
    );

    await expect(
      controller.call('repository.model.removeRemote', {
        key,
        input: { name: 'upstream' },
        mutationId: 'mutation-2',
      })
    ).resolves.toMatchObject({ success: true });
    expect(mutate).toHaveBeenLastCalledWith(
      'removeRemote',
      {
        key: { repository: hostPathFromNative(projectIdentity.path) },
        input: { name: 'upstream' },
        mutationId: 'mutation-2',
      },
      {}
    );
  });

  it('forwards cancellation signals and accepts void addRemote results from older servers', async () => {
    const mutate = vi.fn(async () => ok({ data: undefined, cursors: [] }));
    const controller = createSourceControlWireController({
      runtimes: { client: vi.fn() } as never,
      workspaceIdentity: {
        resolve: vi.fn(async () => checkoutIdentity),
        resolveProject: vi.fn(async () => projectIdentity),
      },
      projects: attachedProjects({
        git: { repository: { model: { def: gitContract.repository.model, mutate } } },
        repository: { repository: hostPathFromNative(projectIdentity.path) },
      }),
      mintOperationCredentials: vi.fn(async () => undefined),
    });
    const abortController = new AbortController();

    await expect(
      controller.call(
        'repository.model.addRemote',
        {
          key: { projectId: projectIdentity.projectId },
          input: { name: 'origin', url: 'https://github.com/generalaction/emdash.git' },
          mutationId: 'mutation-legacy',
        },
        { signal: abortController.signal }
      )
    ).resolves.toEqual(ok({ data: undefined, cursors: [] }));
    expect(mutate).toHaveBeenCalledWith(
      'addRemote',
      {
        key: { repository: hostPathFromNative(projectIdentity.path) },
        input: { name: 'origin', url: 'https://github.com/generalaction/emdash.git' },
        mutationId: 'mutation-legacy',
      },
      expect.objectContaining({ signal: abortController.signal })
    );
  });

  it('reports a mutation an older workspace server does not serve as a Git error', async () => {
    const mutate = vi.fn(async (name: string) => {
      throw new WireError('UNKNOWN_PROCEDURE', `Unknown procedure 'git.repository.model.${name}'`);
    });
    const controller = createSourceControlWireController({
      runtimes: { client: vi.fn() } as never,
      workspaceIdentity: {
        resolve: vi.fn(async () => checkoutIdentity),
        resolveProject: vi.fn(async () => projectIdentity),
      },
      projects: attachedProjects({
        git: { repository: { model: { def: gitContract.repository.model, mutate } } },
        repository: { repository: hostPathFromNative(projectIdentity.path) },
      }),
      mintOperationCredentials: vi.fn(async () => undefined),
    });

    const result = await controller.call('repository.model.removeRemote', {
      key: { projectId: projectIdentity.projectId },
      input: { name: 'origin' },
      mutationId: 'mutation-1',
    });

    expect(result).toEqual(
      err({
        type: 'git_error',
        message:
          'The Emdash workspace server on this machine is too old for this Git action. Update it.',
      })
    );
  });

  it('treats deletePrRef on an older workspace server without the procedure as a quiet no-op', async () => {
    const deletePrRef = vi.fn(async () => {
      throw new WireError('UNKNOWN_PROCEDURE', "Unknown procedure 'git.repository.deletePrRef'");
    });
    const controller = createSourceControlWireController({
      runtimes: { client: vi.fn() } as never,
      workspaceIdentity: {
        resolve: vi.fn(async () => checkoutIdentity),
        resolveProject: vi.fn(async () => projectIdentity),
      },
      projects: attachedProjects({
        git: { repository: { deletePrRef } },
        repository: { repository: hostPathFromNative(projectIdentity.path) },
      }),
      mintOperationCredentials: vi.fn(async () => undefined),
    });

    await expect(
      controller.call('repository.deletePrRef', {
        projectId: projectIdentity.projectId,
        prNumber: 42,
      })
    ).resolves.toEqual(ok(undefined));
    expect(deletePrRef).toHaveBeenCalledWith(
      {
        repository: hostPathFromNative(projectIdentity.path),
        prNumber: 42,
      },
      expect.anything()
    );
  });

  it('returns RuntimeResolveError from fallible procedures and mutations', async () => {
    const resolveError: RuntimeResolveError = {
      type: 'host-unavailable',
      host: LOCAL_HOST_REF,
      reason: 'runtime-unavailable',
      message: 'Runtime unavailable',
    };
    const controller = createSourceControlWireController({
      runtimes: {
        client: async () => err(resolveError),
      } as never,
      workspaceIdentity: {
        resolve: vi.fn(async () => checkoutIdentity),
        resolveProject: vi.fn(async () => projectIdentity),
      },
      projects: {
        requireAttached: vi.fn(() => err(resolveError)),
      },
      mintOperationCredentials: vi.fn(async () => undefined),
    });

    await expect(
      controller.call('checkout.getLog', { workspaceId: checkoutIdentity.workspaceId })
    ).resolves.toEqual(err(resolveError));
    await expect(
      controller.call('repository.model.addRemote', {
        key: { projectId: projectIdentity.projectId },
        input: { name: 'upstream', url: 'git@example.com:org/repo.git' },
        mutationId: 'mutation-1',
      })
    ).resolves.toEqual(err(resolveError));
  });

  it('preserves typed attachment races for repository operations', async () => {
    const unavailable = {
      type: 'attachment-unavailable' as const,
      host: LOCAL_HOST_REF,
      phase: 'waiting' as const,
    };
    const controller = createSourceControlWireController({
      runtimes: { client: vi.fn() } as never,
      workspaceIdentity: {
        resolve: vi.fn(async () => checkoutIdentity),
        resolveProject: vi.fn(async () => projectIdentity),
      },
      projects: {
        requireAttached: vi.fn(() => err(unavailable)),
      },
      mintOperationCredentials: vi.fn(async () => undefined),
    });

    await expect(
      controller.call('repository.model.addRemote', {
        key: { projectId: 'project-1' },
        input: { name: 'upstream', url: 'git@example.com:org/repo.git' },
        mutationId: 'mutation-1',
      })
    ).resolves.toEqual(err(unavailable));
  });
});

describe('pinned push remote decision', () => {
  it('decides pass/force/refuse from the stored pin and live list', () => {
    expect(decidePushRemote(undefined, ['origin'])).toEqual({ kind: 'pass' });
    expect(decidePushRemote('fork', ['origin', 'fork'])).toEqual({
      kind: 'force',
      remote: 'fork',
    });
    expect(decidePushRemote('fork', ['origin'])).toEqual({ kind: 'refuse', remote: 'fork' });
    expect(decidePushRemote('fork', null)).toEqual({ kind: 'force', remote: 'fork' });
  });

  function guardOptions(options: {
    pin?: string;
    remoteNames?: string[] | Error;
    attached?: boolean;
  }) {
    const listRemoteNames = vi.fn(async () => {
      if (options.remoteNames instanceof Error) throw options.remoteNames;
      return options.remoteNames ?? [];
    });
    return {
      listRemoteNames,
      options: {
        loadStoredPushRemote: vi.fn(async () => options.pin),
        projects: {
          requireAttached: vi.fn(() =>
            options.attached === false
              ? err({ type: 'attachment-unavailable' } as never)
              : ok({ gitRepository: { listRemoteNames } } as never)
          ),
        },
      },
    };
  }

  it.each(['push', 'publish'] as const)('%s refuses a stale pin naming it', async (guard) => {
    const h = guardOptions({ pin: 'fork', remoteNames: ['origin'] });
    const rest = guard === 'publish' ? { remote: 'origin' } : { options: { remote: 'origin' } };
    await expect(pinnedPushRemotePatch(h.options, 'project-1', guard, rest)).resolves.toEqual(
      err({ type: 'no_remote', message: 'Pinned push remote "fork" no longer exists.' })
    );
  });

  it.each(['push', 'publish'] as const)(
    '%s forces a valid pin over the renderer-sent remote',
    async (guard) => {
      const h = guardOptions({ pin: 'fork', remoteNames: ['origin', 'fork'] });
      const rest = guard === 'publish' ? { remote: 'origin' } : { options: { remote: 'origin' } };
      await expect(pinnedPushRemotePatch(h.options, 'project-1', guard, rest)).resolves.toEqual(
        ok(guard === 'publish' ? { remote: 'fork' } : { options: { remote: 'fork' } })
      );
    }
  );

  it('passes through untouched with no pin and never reads the remote list', async () => {
    const h = guardOptions({ pin: undefined, remoteNames: ['origin'] });
    const rest = { options: { remote: 'origin' } };
    await expect(pinnedPushRemotePatch(h.options, 'project-1', 'push', rest)).resolves.toEqual(
      ok(rest)
    );
    expect(h.listRemoteNames).not.toHaveBeenCalled();
    expect(h.options.projects.requireAttached).not.toHaveBeenCalled();
  });

  it('forces the pinned name when the remote list cannot be read', async () => {
    const h = guardOptions({ pin: 'fork', remoteNames: new Error('unavailable') });
    await expect(
      pinnedPushRemotePatch(h.options, 'project-1', 'push', { options: { remote: 'origin' } })
    ).resolves.toEqual(ok({ options: { remote: 'fork' } }));
  });

  it('forces the pinned name when the project is not attached', async () => {
    const h = guardOptions({ pin: 'fork', attached: false });
    await expect(
      pinnedPushRemotePatch(h.options, 'project-1', 'publish', { remote: 'origin' })
    ).resolves.toEqual(ok({ remote: 'fork' }));
    expect(h.listRemoteNames).not.toHaveBeenCalled();
  });

  function fakeUpstreamJob(
    def: unknown,
    inputs: Array<{ endpoint: string; input: unknown }>,
    endpoint: string
  ) {
    const state = {
      status: 'succeeded' as const,
      startedAt: 0,
      finishedAt: 0,
      progress: [] as never[],
      result: { output: 'ok' },
    };
    return {
      kind: 'liveJobClientHandle' as const,
      def: def as typeof gitContract.checkout.push,
      start: async (input: unknown) => {
        inputs.push({ endpoint, input });
        return { jobId: 'upstream-1' };
      },
      cancel: async () => {},
      handle: () => ({
        topic: 'fake-upstream',
        snapshot: async () => ({ generation: 1, sequence: 0, timestamp: 0, data: state }),
        attach: async () => () => {},
        asLiveSource: () => {
          throw new Error('unused');
        },
      }),
    };
  }

  function controllerHarness(options: {
    pin?: string | Promise<string | undefined>;
    remoteNames?: string[] | Error;
    attached?: boolean;
  }) {
    const upstreamInputs: Array<{ endpoint: string; input: unknown }> = [];
    const listRemoteNames = vi.fn(async () => {
      if (options.remoteNames instanceof Error) throw options.remoteNames;
      return options.remoteNames ?? [];
    });
    const mintOperationCredentials = vi.fn(async () => undefined);
    const loadStoredPushRemote = vi.fn(async () => options.pin);
    const upstreamGit = {
      checkout: {
        push: fakeUpstreamJob(gitContract.checkout.push, upstreamInputs, 'push'),
        publish: fakeUpstreamJob(gitContract.checkout.publish, upstreamInputs, 'publish'),
        pull: fakeUpstreamJob(gitContract.checkout.pull, upstreamInputs, 'pull'),
      },
    };
    const controller = createSourceControlWireController({
      runtimes: { client: async () => ok({ git: upstreamGit }) } as never,
      workspaceIdentity: {
        resolve: vi.fn(async () => checkoutIdentity),
        resolveProject: vi.fn(async () => projectIdentity),
      },
      projects: {
        requireAttached: vi.fn(() =>
          options.attached === false
            ? err({ type: 'attachment-unavailable' } as never)
            : ok({ gitRepository: { listRemoteNames } } as never)
        ),
      },
      mintOperationCredentials: mintOperationCredentials as never,
      loadStoredPushRemote,
    });
    const wire = createTestWire(sourceControlContract, controller, { validate: 'none' });
    const runJob = async (
      endpoint: 'push' | 'publish' | 'pull',
      input: Record<string, unknown>
    ) => {
      const jobs = createLiveJobReplicaCache(
        sourceControlContract.checkout[endpoint],
        wire.client.checkout[endpoint] as never
      );
      const lease = await jobs.start(input as never);
      const handle = await lease.ready();
      try {
        return await handle.result;
      } finally {
        await lease.release();
        await jobs.dispose();
      }
    };
    return {
      runJob,
      upstreamInputs,
      listRemoteNames,
      loadStoredPushRemote,
      mintOperationCredentials,
      wire,
    };
  }

  it.each(['push', 'publish'] as const)(
    'through the controller, %s with a stale pin never mints credentials or starts upstream',
    async (endpoint) => {
      const h = controllerHarness({ pin: 'fork', remoteNames: ['origin'] });
      await expect(
        h.runJob(endpoint, {
          workspaceId: checkoutIdentity.workspaceId,
          ...(endpoint === 'publish' ? { remote: 'origin' } : { options: { remote: 'origin' } }),
        })
      ).rejects.toMatchObject({
        error: { type: 'no_remote', message: 'Pinned push remote "fork" no longer exists.' },
      });
      expect(h.upstreamInputs).toEqual([]);
      expect(h.mintOperationCredentials).not.toHaveBeenCalled();
      await h.wire.dispose();
    }
  );

  it('through the controller, push forces a valid pin and keeps force', async () => {
    const h = controllerHarness({ pin: 'fork', remoteNames: ['origin', 'fork'] });
    await h.runJob('push', {
      workspaceId: checkoutIdentity.workspaceId,
      options: { remote: 'origin', force: true },
    });
    expect(h.upstreamInputs).toHaveLength(1);
    expect(h.upstreamInputs[0]?.input).toMatchObject({ options: { remote: 'fork', force: true } });
    await h.wire.dispose();
  });

  it('through the controller, publish forces a valid pin', async () => {
    const h = controllerHarness({ pin: 'fork', remoteNames: ['origin', 'fork'] });
    await h.runJob('publish', { workspaceId: checkoutIdentity.workspaceId, remote: 'origin' });
    expect(h.upstreamInputs[0]?.input).toMatchObject({ remote: 'fork' });
    await h.wire.dispose();
  });

  it('through the controller, pull never reads the stored pin', async () => {
    const h = controllerHarness({ pin: 'fork', remoteNames: ['origin'] });
    await h.runJob('pull', { workspaceId: checkoutIdentity.workspaceId });
    expect(h.loadStoredPushRemote).not.toHaveBeenCalled();
    expect(h.upstreamInputs).toHaveLength(1);
    await h.wire.dispose();
  });

  it('through the controller, a push cancelled during the pin read never starts', async () => {
    let resolvePin: ((pin: string | undefined) => void) | undefined;
    const h = controllerHarness({ remoteNames: ['origin', 'fork'] });
    h.loadStoredPushRemote.mockImplementation(
      () => new Promise<string | undefined>((resolve) => (resolvePin = resolve))
    );
    const started = await h.wire.client.checkout.push.start({
      workspaceId: checkoutIdentity.workspaceId,
      options: { remote: 'origin' },
    } as never);
    await h.wire.client.checkout.push.cancel(started.jobId);
    resolvePin!('fork');
    const snapshot = await h.wire.client.checkout.push.handle(started.jobId).snapshot();
    expect(snapshot.data.status).not.toBe('succeeded');
    expect(h.upstreamInputs).toEqual([]);
    expect(h.mintOperationCredentials).not.toHaveBeenCalled();
    await h.wire.dispose();
  });
});

function liveSource(data: unknown): LiveSource {
  return {
    snapshot: async () => ({ generation: 1, sequence: 0, timestamp: 0, data }),
    subscribe: () => () => {},
  };
}
