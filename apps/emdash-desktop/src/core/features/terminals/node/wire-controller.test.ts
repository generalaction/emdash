import { hostRef, LOCAL_HOST_REF, sshConnectionIdOf } from '@emdash/core/primitives/host/api';
import { terminalSessionIdentity } from '@emdash/core/runtimes/terminals/api';
import { err, ok } from '@emdash/shared';
import type { WireFile, LiveSource } from '@emdash/wire/rpc';
import { encodeTopic } from '@emdash/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { terminalsContract } from '../api';
import type { TerminalsRuntimeBroker } from '../api/runtime-adapter';
import { createTerminalsWireController } from './wire-controller';

const identity = {
  projectId: 'project-1',
  workspaceId: 'workspace-1',
  host: LOCAL_HOST_REF,
  path: '/repo/worktree',
} as const;
const controllerDeps = {
  terminalFileSources: { prepare: vi.fn() },
  db: {} as never,
  logger: { warn: vi.fn() } as never,
  projects: { requireAttached: vi.fn(() => ok({} as never)) },
  settings: { get: vi.fn(async () => ({ defaultShell: 'default' })) } as never,
  telemetry: { capture: vi.fn() } as never,
  terminalShell: {
    getColorEnv: vi.fn(async () => ({})),
  } as never,
  sessionLaunchContexts: {
    resolve: vi.fn(async () =>
      ok({
        workspace: identity,
        tmux: false,
        teamConfigBlocked: false,
        env: {},
      })
    ),
  },
  resolveSessionGitCredentials: vi.fn(async () => undefined),
};

describe('createTerminalsWireController', () => {
  it.each([LOCAL_HOST_REF, hostRef('remote', 'remote-1')])(
    'routes shell attachments to their workspace host $type',
    async (host) => {
      const ref = {
        id: 'upload-1',
        name: 'notes.txt',
        mimeType: 'text/plain',
        pathStyle: 'posix' as const,
        targetPath: '/host/attachments/notes.txt',
      };
      const upload = vi.fn(async () => ok(ref));
      const remove = vi.fn(async () => ok(undefined));
      const client = vi.fn(async () =>
        ok({ workspaceRegistry: { attachments: { upload, delete: remove } } })
      );
      const controller = createTerminalsWireController({
        ...controllerDeps,
        runtimes: { client } as unknown as TerminalsRuntimeBroker,
        workspaceIdentity: { resolve: async () => ({ ...identity, host }) },
      });
      const file: WireFile = {
        name: ref.name,
        mimeType: ref.mimeType,
        size: 3,
        stream: async function* () {
          yield new Uint8Array([1, 2, 3]);
        },
        bytes: async () => new Uint8Array([1, 2, 3]),
        file: async () => ({
          name: ref.name,
          mimeType: ref.mimeType,
          stream: async function* () {
            yield new Uint8Array([1, 2, 3]);
          },
        }),
        cancel: vi.fn(),
      };
      const abort = new AbortController();
      await expect(
        controller.call(
          'attachments.upload',
          { workspaceId: identity.workspaceId },
          { uploadFile: file, signal: abort.signal }
        )
      ).resolves.toEqual(ok(ref));
      expect(client).toHaveBeenCalledWith(host);
      expect(upload).toHaveBeenCalledWith(
        { workspaceId: identity.workspaceId },
        expect.objectContaining({ name: 'notes.txt' }),
        { signal: abort.signal }
      );
      await controller.call('attachments.delete', {
        workspaceId: identity.workspaceId,
        attachmentId: ref.id,
      });
      expect(remove).toHaveBeenCalledWith(
        { workspaceId: identity.workspaceId, attachmentId: ref.id },
        {}
      );
    }
  );

  it('translates terminal ids through the resolved client', async () => {
    const sendInput = vi.fn(async () => ok(undefined));
    const client = vi.fn(async () => ok({ terminals: { sendInput } }));
    const controller = createTerminalsWireController({
      ...controllerDeps,
      runtimes: { client } as unknown as TerminalsRuntimeBroker,
      workspaceIdentity: { resolve: vi.fn(async () => identity) },
    });

    await expect(
      controller.call('sendInput', {
        workspaceId: identity.workspaceId,
        terminalId: 'pty:project-1:task-1:terminal-1',
        data: 'echo ready\r',
      })
    ).resolves.toEqual(ok(undefined));

    expect(sendInput).toHaveBeenCalledWith(
      {
        key: {
          workspace: hostFileRefFromNativePath(identity.path),
          id: 'pty:project-1:task-1:terminal-1',
        },
        data: 'echo ready\r',
      },
      {}
    );
    expect(client).toHaveBeenCalledOnce();
  });

  it('returns RuntimeResolveError from fallible terminal procedures', async () => {
    const remoteHost = hostRef('remote', 'ssh-1');
    const resolveError = {
      type: 'host-unavailable' as const,
      host: remoteHost,
      reason: 'runtime-unavailable' as const,
      message: 'Remote runtime sessions are not enabled',
    };
    const controller = createTerminalsWireController({
      ...controllerDeps,
      runtimes: {
        client: async () => err(resolveError),
      } as unknown as TerminalsRuntimeBroker,
      workspaceIdentity: {
        resolve: vi.fn(async () => ({ ...identity, host: remoteHost })),
      },
    });

    await expect(
      controller.call('sendInput', {
        workspaceId: identity.workspaceId,
        terminalId: 'pty:project-1:task-1:terminal-1',
        data: 'echo ready\r',
      })
    ).resolves.toEqual(err(resolveError));
  });

  it('resolves shell availability against the requested host runtime', async () => {
    const availability = [
      { id: 'system' as const, label: 'zsh', isSystemDefault: true, available: true },
    ];
    const getShellAvailability = vi.fn(async () => ok(availability));
    const remoteHost = hostRef('remote', 'ssh-1');
    const client = vi.fn(async () => ok({ terminals: { getShellAvailability } }));
    const controller = createTerminalsWireController({
      ...controllerDeps,
      runtimes: { client } as unknown as TerminalsRuntimeBroker,
      workspaceIdentity: { resolve: vi.fn() },
    });

    await expect(controller.call('getShellAvailability', { host: remoteHost })).resolves.toEqual(
      ok(availability)
    );
    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(getShellAvailability).toHaveBeenCalledWith(undefined);
  });

  it('surfaces RuntimeResolveError when the availability host is unreachable', async () => {
    const remoteHost = hostRef('remote', 'ssh-1');
    const resolveError = {
      type: 'host-unavailable' as const,
      host: remoteHost,
      reason: 'runtime-unavailable' as const,
      message: 'Remote runtime sessions are not enabled',
    };
    const controller = createTerminalsWireController({
      ...controllerDeps,
      runtimes: {
        client: async () => err(resolveError),
      } as unknown as TerminalsRuntimeBroker,
      workspaceIdentity: { resolve: vi.fn() },
    });

    await expect(controller.call('getShellAvailability', { host: remoteHost })).resolves.toEqual(
      err(resolveError)
    );
  });

  it('starts terminals with registry shell setup and DB placement tmux', async () => {
    const terminalRow = {
      id: 'terminal-1',
      projectId: identity.projectId,
      taskId: 'task-1',
      name: 'Terminal',
      shellId: 'default',
      ssh: 0,
    };
    const select = vi.fn().mockReturnValueOnce(selecting(terminalRow));
    const resolveLaunchContext = vi.fn(async () =>
      ok({
        workspace: identity,
        tmux: true,
        teamConfigBlocked: false,
        shellSetup: 'source .workspace-env',
        env: { EMDASH_DEFAULT_BRANCH: 'main' },
      })
    );
    const start = vi.fn(async () => ok(undefined));
    const runtime = {
      terminals: { start },
    };
    const requireAttached = vi.fn(() => ok({} as never));
    const controller = createTerminalsWireController({
      ...controllerDeps,
      db: { select } as never,
      projects: { requireAttached } as never,
      sessionLaunchContexts: { resolve: resolveLaunchContext },
      runtimes: {
        client: vi.fn(async () => ok(runtime)),
      } as unknown as TerminalsRuntimeBroker,
      workspaceIdentity: { resolve: vi.fn(async () => identity) },
    });

    await expect(
      controller.call('hydrate', {
        projectId: identity.projectId,
        taskId: terminalRow.taskId,
        terminalId: terminalRow.id,
      })
    ).resolves.toEqual(
      ok({
        key: {
          workspaceId: identity.workspaceId,
          terminalId: `${identity.projectId}:${terminalRow.taskId}:${terminalRow.id}`,
        },
      })
    );
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        spec: expect.objectContaining({
          shellSetup: 'source .workspace-env',
          tmux: true,
          env: expect.objectContaining({ EMDASH_DEFAULT_BRANCH: 'main' }),
        }),
      })
    );
    expect(resolveLaunchContext).toHaveBeenCalledWith({
      projectId: identity.projectId,
      taskId: terminalRow.taskId,
    });
    expect(requireAttached).toHaveBeenCalledWith(identity.projectId);
  });

  it('removes the row when start throws', async () => {
    const rows: Array<{ id: string }> = [];
    const db = {
      insert: () => ({
        values: (row: { id: string }) => ({
          returning: async () => {
            rows.push(row);
            return [row];
          },
        }),
      }),
      delete: () => ({ where: () => ({ execute: async () => void rows.splice(0) }) }),
    };
    const start = vi.fn(async () => {
      expect(rows).toHaveLength(1);
      throw new Error('Connection lost');
    });
    const controller = createTerminalsWireController({
      ...controllerDeps,
      db: db as never,
      runtimes: {
        client: async () => ok({ terminals: { start } }),
      } as unknown as TerminalsRuntimeBroker,
      workspaceIdentity: { resolve: vi.fn(async () => identity) },
    });

    await expect(
      controller.call('create', {
        id: 'terminal-1',
        projectId: identity.projectId,
        taskId: 'task-1',
        name: 'Terminal',
        shell: 'system',
      })
    ).rejects.toThrow('Connection lost');
    expect(start).toHaveBeenCalledOnce();
    expect(rows).toEqual([]);
  });

  describe('delete', () => {
    const terminal = { projectId: identity.projectId, taskId: 'task-1', terminalId: 'terminal-1' };
    const sessionId = 'project-1:task-1:terminal-1';

    function deleting(
      host: typeof identity.host | ReturnType<typeof hostRef>,
      kill: () => Promise<unknown>
    ) {
      const deleted = vi.fn(async () => undefined);
      const db = {
        select: () => selecting({ workspaceId: identity.workspaceId }),
        delete: () => ({ where: deleted }),
      };
      const killTmuxSessions = vi.fn(async () => ok(undefined));
      const client = vi.fn(async () => ok({ terminals: { kill, killTmuxSessions } }));
      const controller = createTerminalsWireController({
        ...controllerDeps,
        db: db as never,
        runtimes: { client } as unknown as TerminalsRuntimeBroker,
        workspaceIdentity: { resolve: vi.fn(async () => ({ ...identity, host })) },
      });
      const key = {
        workspace: hostFileRefFromNativePath(identity.path, sshConnectionIdOf(host)),
        id: sessionId,
      };
      return { controller, client, deleted, killTmuxSessions, key };
    }

    it.each([LOCAL_HOST_REF, hostRef('remote', 'remote-1')])(
      'ends the tmux session of a terminal the runtime has not started on a $type host',
      async (host) => {
        // After a restart the runtime knows no terminal until its tab is opened, while the
        // terminal's tmux session is still running.
        const kill = vi.fn(async () => err({ type: 'not-found', message: 'not running' }));
        const { controller, client, deleted, killTmuxSessions, key } = deleting(host, kill);

        await expect(controller.call('delete', terminal)).resolves.toEqual(ok(undefined));

        expect(deleted).toHaveBeenCalledOnce();
        expect(client).toHaveBeenCalledWith(host);
        expect(kill).toHaveBeenCalledExactlyOnceWith({ key });
        expect(killTmuxSessions).toHaveBeenCalledExactlyOnceWith({
          sessionIdentities: [terminalSessionIdentity(key), sessionId],
          workspaceLabel: 'worktree',
        });
      }
    );

    it('ends a terminal the runtime has started through the runtime alone', async () => {
      const kill = vi.fn(async () => ok(undefined));
      const { controller, killTmuxSessions, key } = deleting(LOCAL_HOST_REF, kill);

      await expect(controller.call('delete', terminal)).resolves.toEqual(ok(undefined));

      expect(kill).toHaveBeenCalledExactlyOnceWith({ key });
      expect(killTmuxSessions).not.toHaveBeenCalled();
    });

    it('deletes the terminal when its host cannot be reached', async () => {
      const kill = vi.fn(async () => {
        throw new Error('Connection lost');
      });
      const { controller, deleted, killTmuxSessions } = deleting(LOCAL_HOST_REF, kill);

      await expect(controller.call('delete', terminal)).resolves.toEqual(ok(undefined));

      expect(deleted).toHaveBeenCalledOnce();
      expect(killTmuxSessions).not.toHaveBeenCalled();
    });
  });

  it('resolves the output source for the workspace host', async () => {
    const source = liveSource();
    const handle = vi.fn(() => ({ asLiveSource: () => source }));
    const controller = createTerminalsWireController({
      ...controllerDeps,
      runtimes: {
        client: async () => ok({ terminals: { output: { handle } } }),
      } as unknown as TerminalsRuntimeBroker,
      workspaceIdentity: { resolve: vi.fn(async () => identity) },
    });
    const key = {
      workspaceId: identity.workspaceId,
      terminalId: 'pty:project-1:task-1:terminal-1',
    };
    const lease = controller.acquireLive(encodeTopic(terminalsContract.output.id, key));

    const output = await lease?.ready();
    const unsubscribe = await output?.subscribe(vi.fn());
    expect(handle).toHaveBeenCalledWith({
      workspace: hostFileRefFromNativePath(identity.path),
      id: key.terminalId,
    });

    unsubscribe?.();
    await lease?.release();
  });
});

function liveSource(): LiveSource {
  return {
    snapshot: async () => ({
      generation: 1,
      sequence: 0,
      timestamp: 0,
      data: { baseOffset: 0, text: '', truncated: false },
    }),
    subscribe: () => () => {},
  };
}

function selecting<T>(row: T) {
  return {
    from: () => ({
      where: () => ({
        limit: async () => [row],
      }),
    }),
  };
}
