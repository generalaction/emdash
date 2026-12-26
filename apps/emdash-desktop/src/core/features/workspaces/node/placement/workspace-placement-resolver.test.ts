import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { createPathProfile, type PathProfile } from '@emdash/core/primitives/path/api';
import { runtimeHostUnavailable } from '@emdash/core/primitives/runtime-resolution/api';
import type { RuntimeSessionResolution } from '@emdash/core/services/runtime-broker/api';
import { err, ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import { WorkspacePlacementResolver } from '@core/features/workspaces/api/node/placement/workspace-placement-resolver';
import {
  dirnameHostPath,
  hostPathFromNative,
  nativePathFromHost,
} from '@core/primitives/desktop-runtime/api';
import type { LocalProject } from '@core/primitives/projects/api';

const project: LocalProject = {
  type: 'local',
  id: 'project-1',
  name: 'Emdash',
  path: '/home/jona/emdash/repositories/emdash',
  baseRef: 'main',
  repositoryWorkspaceId: null,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
};

function makeResolver(options: {
  home?: string;
  pathProfile?: PathProfile;
  omitPathProfile?: boolean;
  existingPaths?: string[];
  registeredPaths?: string[];
  missingParents?: string[];
  appOverrides?: Record<string, string>;
  projectOverride?: string;
  hostWorktreeRoot?: string;
  homeError?: Error;
}) {
  const existingPaths = new Set(options.existingPaths ?? []);
  const registeredPaths = new Set(options.registeredPaths ?? []);
  const missingParents = new Set(options.missingParents ?? []);
  const getHomeDir = vi.fn(async () => {
    if (options.homeError) throw options.homeError;
    const home = options.home ?? '/home/jona';
    return {
      path: hostPathFromNative(home),
      ...(options.omitPathProfile
        ? {}
        : {
            profile:
              options.pathProfile ??
              createPathProfile({
                style: hostPathFromNative(home).root.kind === 'posix' ? 'posix' : 'win32',
              }),
          }),
    };
  });
  const exists = vi.fn(async ({ path: target }) => {
    const candidate = nativePathFromHost(target);
    if (missingParents.has(dirnameHostPath(candidate))) {
      return err({ type: 'not-found' as const, path: '' });
    }
    return ok({ exists: existingPaths.has(candidate) });
  });
  const hostSettings = {
    get: vi.fn(async () =>
      ok({
        settings: options.hostWorktreeRoot ? { worktreeRoot: options.hostWorktreeRoot } : {},
        parseError: false,
      })
    ),
  };
  const broker = {
    client: vi.fn(async (): Promise<RuntimeSessionResolution> =>
      ok({ files: { getHomeDir, fs: { exists } }, hostSettings } as never)
    ),
  };
  const resolver = new WorkspacePlacementResolver({
    broker: broker as never,
    getSettings: () => ({
      getWithMeta: vi.fn(async () => ({
        value: {},
        defaults: {},
        overrides: options.appOverrides ?? {},
      })) as never,
    }),
    findProjectByPath: vi.fn(async (_host, candidate) =>
      registeredPaths.has(candidate) ? project : undefined
    ),
    getStoredProjectWorktreeRoot: vi.fn(async () => options.projectOverride),
  });
  return { resolver, broker, exists, getHomeDir };
}

describe('WorkspacePlacementResolver', () => {
  it('resolves the default repositories root on the target host', async () => {
    const { resolver } = makeResolver({ home: '/home/remote' });

    await expect(resolver.resolveRepositoriesRoot(hostRef('remote', 'ssh-1'))).resolves.toEqual({
      success: true,
      data: '/home/remote/emdash/repositories',
    });
  });

  it('resolves a task worktree after a pre-connection home lookup failed', async () => {
    const host = hostRef('remote', 'ssh-1');
    const { resolver, broker, getHomeDir } = makeResolver({ home: '/home/remote' });
    const failure = runtimeHostUnavailable(
      host,
      'runtime-unavailable',
      'Host runtime is not currently usable'
    );
    broker.client.mockResolvedValueOnce(err(failure));
    await expect(resolver.resolveRepositoriesRoot(host)).resolves.toEqual(err(failure));

    // The connection is healthy now; task creation reuses the same placement resolver.
    await expect(
      resolver.resolveWorktreeRoot({ ...project, type: 'ssh', connectionId: host.id })
    ).resolves.toEqual(ok('/home/remote/emdash/worktrees'));
    expect(getHomeDir).toHaveBeenCalledOnce();
  });

  it('machine edit re-queries home directory', async () => {
    const host = hostRef('remote', 'ssh-1');
    const { resolver, getHomeDir } = makeResolver({ home: '/home/old' });
    const root = () => resolver.resolveRepositoriesRoot(host);
    await expect(root()).resolves.toEqual(ok('/home/old/emdash/repositories'));

    getHomeDir.mockResolvedValue({
      path: hostPathFromNative('/home/new'),
      profile: createPathProfile({ style: 'posix' }),
    });
    // Neither a dropped connection nor an edit of another machine changes this one's login.
    resolver.handleHostInvalidation({ connectionId: 'ssh-1', reason: 'connection-lost' });
    resolver.handleHostInvalidation({ connectionId: 'ssh-2', reason: 'machine-mutation' });
    await expect(root()).resolves.toEqual(ok('/home/old/emdash/repositories'));
    expect(getHomeDir).toHaveBeenCalledOnce();

    resolver.handleHostInvalidation({ connectionId: 'ssh-1', reason: 'machine-mutation' });
    await expect(root()).resolves.toEqual(ok('/home/new/emdash/repositories'));
    expect(getHomeDir).toHaveBeenCalledTimes(2);
  });

  it('retries a failed home request and shares successful metadata across callers', async () => {
    const host = hostRef('remote', 'ssh-1');
    const { resolver, getHomeDir } = makeResolver({ home: '/home/remote' });
    getHomeDir.mockRejectedValueOnce(new Error('Connection closed'));
    await expect(resolver.resolveRepositoriesRoot(host)).resolves.toMatchObject({
      success: false,
      error: { type: 'host-home-unavailable' },
    });

    const expected = ok('/home/remote/emdash/repositories');
    await expect(
      Promise.all([resolver.resolveRepositoriesRoot(host), resolver.resolveRepositoriesRoot(host)])
    ).resolves.toEqual([expected, expected]);
    await expect(resolver.resolveRepositoriesRoot(host)).resolves.toEqual(expected);
    expect(getHomeDir).toHaveBeenCalledTimes(2);
  });

  it('expands the configured repositories root against the target host home', async () => {
    const { resolver } = makeResolver({
      home: '/home/remote',
      appOverrides: { defaultProjectsDirectory: '~/source' },
    });

    await expect(resolver.resolveRepositoriesRoot(hostRef('remote', 'ssh-1'))).resolves.toEqual({
      success: true,
      data: '/home/remote/source',
    });
  });

  it('propagates host-home failures while resolving the repositories root', async () => {
    const { resolver } = makeResolver({ homeError: new Error('home unavailable') });

    await expect(resolver.resolveRepositoriesRoot(LOCAL_HOST_REF)).resolves.toEqual({
      success: false,
      error: { type: 'host-home-unavailable', message: 'home unavailable' },
    });
  });

  it('uses a POSIX-only fallback for older remote servers without path metadata', async () => {
    const { resolver } = makeResolver({ home: '/home/remote', omitPathProfile: true });

    await expect(resolver.resolveRepositoriesRoot(hostRef('remote', 'ssh-1'))).resolves.toEqual({
      success: true,
      data: '/home/remote/emdash/repositories',
    });
  });

  it('does not guess local path semantics when metadata is missing', async () => {
    const { resolver } = makeResolver({ home: 'C:\\Users\\dev', omitPathProfile: true });

    await expect(resolver.resolveRepositoriesRoot(LOCAL_HOST_REF)).resolves.toEqual({
      success: false,
      error: {
        type: 'host-home-unavailable',
        message: 'The host did not report its filesystem path semantics',
      },
    });
  });

  it('derives the project pool from the target host default', async () => {
    const { resolver, getHomeDir } = makeResolver({ home: '/home/jona' });

    await expect(resolver.resolveWorktreePool(project)).resolves.toEqual({
      success: true,
      data: '/home/jona/emdash/worktrees/emdash-ba5cbeaf',
    });
    await resolver.resolveWorktreePool(project);
    expect(getHomeDir).toHaveBeenCalledTimes(1);
  });

  describe('repositories that contain the built-in worktree root (issue #3462)', () => {
    const remote = hostRef('remote', 'ssh-1');

    it('moves the built-in root beside a local repository at ~/emdash', async () => {
      const { resolver } = makeResolver({ home: '/home/jona' });
      const emdashCheckout = { ...project, path: '/home/jona/emdash' };

      await expect(resolver.resolveWorktreeRoot(emdashCheckout)).resolves.toEqual(
        ok('/home/jona/emdash-worktrees')
      );
      const pool = await resolver.resolveWorktreePool(emdashCheckout);
      expect(pool).toMatchObject({ success: true });
      expect(pool.success && pool.data.startsWith('/home/jona/emdash-worktrees/emdash-')).toBe(
        true
      );
    });

    it('moves the built-in root beside a remote repository at ~/emdash', async () => {
      const { resolver } = makeResolver({ home: '/home/dev' });

      await expect(
        resolver.resolveWorktreeRoot({
          ...project,
          type: 'ssh',
          connectionId: remote.id,
          path: '/home/dev/emdash',
        })
      ).resolves.toEqual(ok('/home/dev/emdash-worktrees'));
    });

    it('keeps ~/emdash/worktrees for repositories that do not contain it', async () => {
      const { resolver } = makeResolver({ home: '/home/jona' });

      await expect(resolver.resolveWorktreeRoot(project)).resolves.toEqual(
        ok('/home/jona/emdash/worktrees')
      );
      await expect(
        resolver.resolveWorktreeRoot({
          ...project,
          type: 'ssh',
          connectionId: remote.id,
          path: '/home/jona/src/emdash',
        })
      ).resolves.toEqual(ok('/home/jona/emdash/worktrees'));
    });

    it('never rewrites an explicit per-project root that overlaps the repository', async () => {
      const { resolver } = makeResolver({
        home: '/home/jona',
        projectOverride: '~/emdash/worktrees',
      });

      await expect(
        resolver.resolveWorktreeRoot({ ...project, path: '/home/jona/emdash' })
      ).resolves.toEqual(ok('/home/jona/emdash/worktrees'));
    });

    it('never rewrites an explicit host default that overlaps the repository', async () => {
      const { resolver } = makeResolver({
        home: '/home/dev',
        hostWorktreeRoot: '/home/dev/emdash/.worktrees',
      });

      await expect(
        resolver.resolveWorktreeRoot({
          ...project,
          type: 'ssh',
          connectionId: remote.id,
          path: '/home/dev/emdash',
        })
      ).resolves.toEqual(ok('/home/dev/emdash/.worktrees'));
    });
  });

  it('expands a per-project override against the target host home', async () => {
    const { resolver } = makeResolver({
      home: '/home/remote',
      projectOverride: '~/fast-worktrees',
    });

    const remoteProject = {
      ...project,
      type: 'ssh' as const,
      connectionId: 'ssh-1',
      path: '/srv/repositories/emdash',
    };
    const result = await resolver.resolveWorktreePool(remoteProject);

    expect(result).toMatchObject({
      success: true,
      data: expect.stringMatching(/^\/home\/remote\/fast-worktrees\/emdash-[a-f0-9]{8}$/u),
    });
  });

  it('uses the host-settings worktree root when the project has no override', async () => {
    const { resolver } = makeResolver({
      home: '/home/jona',
      hostWorktreeRoot: '~/host-worktrees',
    });

    const result = await resolver.resolveWorktreePool(project);

    expect(result).toMatchObject({
      success: true,
      data: expect.stringMatching(/^\/home\/jona\/host-worktrees\/emdash-[a-f0-9]{8}$/u),
    });
  });

  it('prefers the per-project override over the host-settings worktree root', async () => {
    const { resolver } = makeResolver({
      home: '/home/jona',
      hostWorktreeRoot: '~/host-worktrees',
      projectOverride: '~/project-worktrees',
    });

    const result = await resolver.resolveWorktreePool(project);

    expect(result).toMatchObject({
      success: true,
      data: expect.stringMatching(/^\/home\/jona\/project-worktrees\/emdash-[a-f0-9]{8}$/u),
    });
  });

  it('degrades an unusable project override to the host worktree root', async () => {
    const { resolver } = makeResolver({
      home: '/home/jona',
      hostWorktreeRoot: '~/host-worktrees',
      projectOverride: 'C:\\never-works',
    });

    const result = await resolver.resolveWorktreePool(project);

    expect(result).toMatchObject({
      success: true,
      data: expect.stringMatching(/^\/home\/jona\/host-worktrees\/emdash-[a-f0-9]{8}$/u),
    });
  });

  it('degrades unusable project and host roots to the built-in root', async () => {
    const { resolver } = makeResolver({
      home: '/home/jona',
      hostWorktreeRoot: 'D:\\also-foreign',
      projectOverride: 'C:\\never-works',
    });

    const result = await resolver.resolveWorktreePool(project);

    expect(result).toMatchObject({
      success: true,
      data: expect.stringMatching(/^\/home\/jona\/emdash\/worktrees\/emdash-[a-f0-9]{8}$/u),
    });
  });

  it('resolves a relative host root inside the project', async () => {
    const { resolver } = makeResolver({
      home: '/home/jona',
      hostWorktreeRoot: '.worktrees',
    });

    const result = await resolver.resolveWorktreePool(project);

    expect(result).toMatchObject({
      success: true,
      data: expect.stringMatching(
        /^\/home\/jona\/emdash\/repositories\/emdash\/\.worktrees\/emdash-[a-f0-9]{8}$/u
      ),
    });
  });

  it('resolves a new path under an existing parent', async () => {
    const { resolver, exists } = makeResolver({ home: '/home/jona' });

    await expect(
      resolver.resolveRepositoryDestination(LOCAL_HOST_REF, 'emdash', '/chosen')
    ).resolves.toEqual({ success: true, data: '/chosen/emdash' });
    expect(exists).toHaveBeenCalledWith(
      expect.objectContaining({ path: hostPathFromNative('/chosen/emdash') })
    );
  });

  it('treats a missing parent directory as an available candidate', async () => {
    const { resolver } = makeResolver({
      home: '/home/jona',
      missingParents: ['/home/jona/emdash/repositories'],
    });

    await expect(resolver.resolveRepositoryDestination(LOCAL_HOST_REF, 'api')).resolves.toEqual({
      success: true,
      data: '/home/jona/emdash/repositories/api',
    });
  });

  it('suffixes clone destinations occupied in either the filesystem or project registry', async () => {
    const { resolver } = makeResolver({
      home: '/home/jona',
      existingPaths: ['/chosen/emdash'],
      registeredPaths: ['/chosen/emdash-2'],
    });

    await expect(
      resolver.resolveRepositoryDestination(LOCAL_HOST_REF, 'emdash', '/chosen')
    ).resolves.toEqual({ success: true, data: '/chosen/emdash-3' });
  });

  it('uses an explicit app root on the target host when the UI does not choose one', async () => {
    const { resolver } = makeResolver({
      appOverrides: { defaultProjectsDirectory: '~/source' },
    });

    await expect(
      resolver.resolveRepositoryDestination(hostRef('remote', 'ssh-1'), 'api')
    ).resolves.toEqual({ success: true, data: '/home/jona/source/api' });
  });

  it('does not apply a desktop absolute repositories root to a remote host', async () => {
    const { resolver } = makeResolver({
      home: '/home/remote',
      appOverrides: { defaultProjectsDirectory: 'C:\\Users\\local\\source' },
    });

    await expect(
      resolver.resolveRepositoryDestination(hostRef('remote', 'ssh-1'), 'api')
    ).resolves.toEqual({ success: true, data: '/home/remote/emdash/repositories/api' });
  });

  it('allocates local Windows drive and UNC destinations without desktop path semantics', async () => {
    const drive = makeResolver({ home: 'C:\\Users\\dev' });
    await expect(
      drive.resolver.resolveRepositoryDestination(LOCAL_HOST_REF, 'api')
    ).resolves.toEqual({
      success: true,
      data: 'C:\\Users\\dev\\emdash\\repositories\\api',
    });

    const unc = makeResolver({ home: '\\\\server\\share\\Users\\dev' });
    await expect(
      unc.resolver.resolveRepositoryDestination(
        LOCAL_HOST_REF,
        'api',
        '\\\\server\\share\\repositories'
      )
    ).resolves.toEqual({
      success: true,
      data: '\\\\server\\share\\repositories\\api',
    });
  });

  it('returns runtime and filesystem failures without allocating a path', async () => {
    const runtimeFailure = {
      type: 'runtime-host-unavailable' as const,
      host: LOCAL_HOST_REF,
      message: 'offline',
    };
    const resolver = new WorkspacePlacementResolver({
      broker: {
        client: async () => err(runtimeFailure),
      } as never,
      getSettings: () => ({ getWithMeta: vi.fn() }) as never,
      findProjectByPath: vi.fn(),
      getStoredProjectWorktreeRoot: vi.fn(),
    });

    await expect(resolver.resolveRepositoryDestination(LOCAL_HOST_REF, 'repo')).resolves.toEqual(
      err(runtimeFailure)
    );
  });
});
