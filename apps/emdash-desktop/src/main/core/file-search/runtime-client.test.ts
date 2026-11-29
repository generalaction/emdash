import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import { encodeResourceUri, hostFileRef } from '@emdash/core/primitives/path/api';
import { err, ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { WireError } from '@emdash/wire/rpc';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPathFromNative, portablePath } from '@core/primitives/desktop-runtime/api';
import { createFileSearchRuntime, searchFileSearchRoot } from './runtime-client';

const mocks = vi.hoisted(() => ({
  client: vi.fn(),
  state: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
  evictRoot: vi.fn(),
  searchPaths: vi.fn(),
  getSearchExclusions: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@main/lib/logger', () => ({
  log: { warn: mocks.warn, info: mocks.info },
}));

function createRuntime(
  hostReadiness?: Parameters<typeof createFileSearchRuntime>[1]['hostReadiness']
) {
  return createFileSearchRuntime({ client: mocks.client } as never, {
    getSearchExclusions: mocks.getSearchExclusions,
    hostReadiness,
  });
}

/** A controllable Host readiness source, as the desktop wires from Host availability. */
function fakeHostReadiness(initiallyReady: boolean) {
  let ready = initiallyReady;
  const listeners = new Set<(host: HostRef) => void>();
  return {
    readiness: {
      ready: () => ready,
      onReady: (listener: (host: HostRef) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    becomeReady(host: HostRef) {
      ready = true;
      for (const listener of listeners) listener(host);
    },
  };
}

const remoteHost = hostRef('remote', 'machine-1');
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('file-search runtime client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSearchExclusions.mockResolvedValue(['node_modules']);
    mocks.state.mockImplementation(() => ({ attach: mocks.attach }));
    mocks.attach.mockResolvedValue(mocks.detach);
    mocks.evictRoot.mockResolvedValue(ok());
    mocks.client.mockResolvedValue(
      ok({
        fileSearch: {
          activeRoot: { state: mocks.state },
          evictRoot: mocks.evictRoot,
          searchPaths: mocks.searchPaths,
        },
      })
    );
  });

  it('shares one status attachment until every acquisition releases it', async () => {
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');

    await runtime.acquireRoot(root, LOCAL_HOST_REF);
    expect(mocks.state).toHaveBeenCalledWith({ root, exclusions: ['node_modules'] }, 'status');
    expect(mocks.attach).toHaveBeenCalledOnce();
    expect(mocks.client).toHaveBeenCalledWith(LOCAL_HOST_REF);

    // A second interest shares the attachment but owns a separate release.
    await runtime.acquireRoot(root, LOCAL_HOST_REF);
    expect(mocks.attach).toHaveBeenCalledOnce();

    await runtime.releaseRoot(root, LOCAL_HOST_REF);
    expect(mocks.detach).not.toHaveBeenCalled();

    await runtime.releaseRoot(root, LOCAL_HOST_REF);
    expect(mocks.detach).toHaveBeenCalledOnce();

    // An unbalanced extra release is a no-op.
    await runtime.releaseRoot(root, LOCAL_HOST_REF);
    expect(mocks.detach).toHaveBeenCalledOnce();
  });

  it('does not attach when the last interest releases during exclusion resolution', async () => {
    const exclusions = deferred<readonly string[]>();
    mocks.getSearchExclusions.mockReturnValueOnce(exclusions.promise);
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');

    const acquiring = runtime.acquireRoot(root, LOCAL_HOST_REF);
    await vi.waitFor(() => expect(mocks.getSearchExclusions).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });
    const releasing = runtime.releaseRoot(root, LOCAL_HOST_REF);
    exclusions.resolve(['node_modules']);
    await Promise.all([acquiring, releasing]);

    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.detach).not.toHaveBeenCalled();
  });

  it('coalesces concurrent acquisitions before exclusion resolution', async () => {
    const exclusions = deferred<readonly string[]>();
    mocks.getSearchExclusions.mockReturnValueOnce(exclusions.promise);
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');

    const first = runtime.acquireRoot(root, LOCAL_HOST_REF);
    const second = runtime.acquireRoot(root, LOCAL_HOST_REF);
    await vi.waitFor(() => expect(mocks.getSearchExclusions).toHaveBeenCalledOnce(), {
      timeout: 10_000,
    });
    exclusions.resolve(['node_modules']);
    await Promise.all([first, second]);

    expect(mocks.attach).toHaveBeenCalledOnce();
    await runtime.releaseRoot(root, LOCAL_HOST_REF);
    expect(mocks.detach).not.toHaveBeenCalled();
    await runtime.releaseRoot(root, LOCAL_HOST_REF);
    expect(mocks.detach).toHaveBeenCalledOnce();
  });

  it('does not resurrect a released root while refreshing exclusions', async () => {
    const attached = deferred<typeof mocks.detach>();
    mocks.getSearchExclusions
      .mockResolvedValueOnce(['node_modules'])
      .mockResolvedValueOnce(['dist']);
    mocks.attach.mockReturnValueOnce(attached.promise).mockResolvedValue(mocks.detach);
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');

    const acquiring = runtime.acquireRoot(root, LOCAL_HOST_REF);
    await vi.waitFor(() => expect(mocks.attach).toHaveBeenCalledOnce(), { timeout: 10_000 });
    const refreshing = runtime.refreshExclusions();
    await vi.waitFor(() => expect(mocks.getSearchExclusions).toHaveBeenCalledTimes(2), {
      timeout: 10_000,
    });
    // Let refresh enter closeLease(), where it waits for the pending attachment.
    await Promise.resolve();
    const releasing = runtime.releaseRoot(root, LOCAL_HOST_REF);

    attached.resolve(mocks.detach);
    await Promise.all([acquiring, refreshing, releasing]);

    expect(mocks.attach).toHaveBeenCalledOnce();
    expect(mocks.detach).toHaveBeenCalledOnce();
  });

  it('routes lease attachments through the workspace host client', async () => {
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');
    const remoteHost = hostRef('remote', 'machine-1');

    await runtime.acquireRoot(root, remoteHost);
    await runtime.releaseRoot(root, remoteHost);

    expect(mocks.client).toHaveBeenCalledTimes(1);
    expect(mocks.client).toHaveBeenCalledWith(remoteHost);
    expect(mocks.state).toHaveBeenCalledWith({ root, exclusions: ['node_modules'] }, 'status');
    expect(mocks.detach).toHaveBeenCalledOnce();
  });

  describe('while the host is unavailable', () => {
    const unavailable = err({ type: 'host-unavailable', reason: 'offline', message: 'offline' });

    it('attaches a root acquired during an outage once the host is ready', async () => {
      const host = fakeHostReadiness(false);
      const runtime = createRuntime(host.readiness);
      const root = hostPathFromNative('/repo');
      mocks.client.mockResolvedValueOnce(unavailable);

      await runtime.acquireRoot(root, remoteHost);
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(mocks.warn).not.toHaveBeenCalled();
      expect(mocks.info).toHaveBeenCalledOnce();

      // Another Host becoming ready changes nothing.
      host.becomeReady(hostRef('remote', 'machine-2'));
      await settle();
      expect(mocks.attach).not.toHaveBeenCalled();

      host.becomeReady(remoteHost);
      await vi.waitFor(() => expect(mocks.attach).toHaveBeenCalledOnce(), { timeout: 10_000 });
      await runtime.releaseRoot(root, remoteHost);
      expect(mocks.detach).toHaveBeenCalledOnce();
    });

    it('retries an attach the disconnected connection refused once the host is ready', async () => {
      const host = fakeHostReadiness(false);
      const runtime = createRuntime(host.readiness);
      const root = hostPathFromNative('/repo');
      mocks.attach.mockRejectedValueOnce(
        new WireError('DISCONNECTED', 'Wire held-call buffer is full while disconnected')
      );

      await runtime.acquireRoot(root, remoteHost);
      expect(mocks.attach).toHaveBeenCalledOnce();
      expect(mocks.warn).not.toHaveBeenCalled();

      host.becomeReady(remoteHost);
      await vi.waitFor(() => expect(mocks.attach).toHaveBeenCalledTimes(2), { timeout: 10_000 });
      await runtime.releaseRoot(root, remoteHost);
      expect(mocks.detach).toHaveBeenCalledOnce();
    });

    it('does not retry in a loop when the host reports ready but still refuses', async () => {
      const host = fakeHostReadiness(true);
      const runtime = createRuntime(host.readiness);
      const root = hostPathFromNative('/repo');
      mocks.client.mockResolvedValue(unavailable);

      await runtime.acquireRoot(root, remoteHost);
      await settle();
      // The first attempt and one immediate retry, then it waits for a ready transition.
      expect(mocks.client).toHaveBeenCalledTimes(2);
      await settle();
      expect(mocks.client).toHaveBeenCalledTimes(2);
    });

    it('drops the wait when the last interest is released', async () => {
      const host = fakeHostReadiness(false);
      const runtime = createRuntime(host.readiness);
      const root = hostPathFromNative('/repo');
      mocks.client.mockResolvedValueOnce(unavailable);
      await runtime.acquireRoot(root, remoteHost);
      await runtime.releaseRoot(root, remoteHost);

      host.becomeReady(remoteHost);
      await settle();
      expect(mocks.attach).not.toHaveBeenCalled();
    });
  });

  describe('lease reattach failures', () => {
    type AttachOptions = {
      onReattach(): void;
      onReattachError(error: unknown, context: { retrying: boolean }): void;
    };
    async function attachedLease() {
      const runtime = createRuntime();
      await runtime.acquireRoot(hostPathFromNative('/repo'), remoteHost);
      return mocks.attach.mock.calls[0]?.[1] as AttachOptions;
    }

    it('reports retried reattach failures once, when the lease reattaches', async () => {
      const options = await attachedLease();
      const disconnected = new WireError('DISCONNECTED', 'Wire transport disconnected');
      options.onReattachError(disconnected, { retrying: true });
      options.onReattachError(disconnected, { retrying: true });
      options.onReattachError(disconnected, { retrying: true });
      expect(mocks.warn).not.toHaveBeenCalled();

      options.onReattach();
      expect(mocks.warn).toHaveBeenCalledOnce();
      expect(mocks.warn).toHaveBeenCalledWith(
        'File-search root lease reattach failed while the host was unavailable',
        expect.objectContaining({ host: remoteHost, failures: 3 })
      );

      // The count is per outage: a later clean reattach reports nothing.
      options.onReattach();
      expect(mocks.warn).toHaveBeenCalledOnce();
    });

    it('warns at once about a reattach failure that is not retried', async () => {
      const options = await attachedLease();
      options.onReattachError(new WireError('UNKNOWN_TOPIC', 'gone'), { retrying: false });
      expect(mocks.warn).toHaveBeenCalledWith(
        'File-search root lease reattach failed',
        expect.objectContaining({ host: remoteHost, error: expect.stringContaining('gone') })
      );
    });
  });

  it('re-leases under the new policy when refreshed exclusions differ, detach before attach', async () => {
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');
    mocks.getSearchExclusions
      .mockResolvedValueOnce(['node_modules'])
      .mockResolvedValueOnce(['dist']);

    await runtime.acquireRoot(root, LOCAL_HOST_REF);
    const calls: string[] = [];
    mocks.detach.mockImplementation(() => calls.push('detach'));
    mocks.attach.mockImplementation(async () => {
      calls.push('attach');
      return mocks.detach;
    });

    await runtime.refreshExclusions();

    // Break-before-make so the ordered transport hands the root over.
    expect(calls).toEqual(['detach', 'attach']);
    expect(mocks.state).toHaveBeenNthCalledWith(2, { root, exclusions: ['dist'] }, 'status');
  });

  it('keeps the existing lease when refreshed exclusions are unchanged', async () => {
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');

    await runtime.acquireRoot(root, LOCAL_HOST_REF);
    await runtime.refreshExclusions();

    expect(mocks.attach).toHaveBeenCalledOnce();
    expect(mocks.detach).not.toHaveBeenCalled();
  });

  it('keeps the newest policy when exclusion refreshes resolve out of order', async () => {
    const stale = deferred<readonly string[]>();
    const latest = deferred<readonly string[]>();
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');
    await runtime.acquireRoot(root, LOCAL_HOST_REF);
    mocks.getSearchExclusions
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(latest.promise);

    const first = runtime.refreshExclusions();
    await vi.waitFor(() => expect(mocks.getSearchExclusions).toHaveBeenCalledTimes(2), {
      timeout: 10_000,
    });
    const second = runtime.refreshExclusions();
    await vi.waitFor(() => expect(mocks.getSearchExclusions).toHaveBeenCalledTimes(3), {
      timeout: 10_000,
    });

    latest.resolve(['latest']);
    await second;
    stale.resolve(['stale']);
    await first;

    expect(mocks.attach).toHaveBeenCalledTimes(2);
    expect(mocks.state).toHaveBeenLastCalledWith({ root, exclusions: ['latest'] }, 'status');
  });

  it('keeps refreshed policy when a same-revision acquisition resolves late', async () => {
    const refreshRead = deferred<readonly string[]>();
    const acquisitionRead = deferred<readonly string[]>();
    mocks.getSearchExclusions
      .mockReturnValueOnce(refreshRead.promise)
      .mockReturnValueOnce(acquisitionRead.promise);
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');

    // Acquisition queues its read; refresh increments the revision and reads first.
    const acquiring = runtime.acquireRoot(root, LOCAL_HOST_REF);
    const refreshing = runtime.refreshExclusions();
    await vi.waitFor(() => expect(mocks.getSearchExclusions).toHaveBeenCalledTimes(2), {
      timeout: 10_000,
    });

    refreshRead.resolve(['new-policy']);
    await Promise.resolve();
    acquisitionRead.resolve(['old-policy']);
    await Promise.all([acquiring, refreshing]);

    expect(mocks.attach).toHaveBeenCalledOnce();
    expect(mocks.state).toHaveBeenLastCalledWith({ root, exclusions: ['new-policy'] }, 'status');
  });

  it('releases the lease before evicting the durable index', async () => {
    const runtime = createRuntime();
    const root = hostPathFromNative('/repo');

    await runtime.acquireRoot(root, LOCAL_HOST_REF);
    await runtime.acquireRoot(root, LOCAL_HOST_REF);
    await runtime.evictRoot(root, LOCAL_HOST_REF);

    expect(mocks.detach).toHaveBeenCalledOnce();
    expect(mocks.evictRoot).toHaveBeenCalledWith({ root });

    await runtime.releaseRoot(root, LOCAL_HOST_REF);
    expect(mocks.detach).toHaveBeenCalledOnce();
  });

  it('searches only files and preserves canonical identity plus the relative coordinate', async () => {
    const root = hostFileRef(hostRef('remote', 'machine-1'), hostPathFromNative('/repo'));
    const relativePath = portablePath('src/index.ts');
    mocks.searchPaths.mockResolvedValue(
      ok({ hits: [{ path: relativePath, kind: 'file' as const }] })
    );

    const client = { searchPaths: mocks.searchPaths } as never;
    await expect(searchFileSearchRoot(client, root, 'index', 500)).resolves.toEqual([
      {
        resource: encodeResourceUri(
          hostFileRef(root.host, hostPathFromNative('/repo/src/index.ts'))
        ),
        relativePath,
        filename: 'index.ts',
      },
    ]);
    expect(mocks.searchPaths).toHaveBeenCalledWith({
      root: root.path,
      query: 'index',
      kinds: ['file'],
      limit: 200,
    });
  });

  it('quietly omits file hits while a root index is still being built', async () => {
    const root = hostFileRef(LOCAL_HOST_REF, hostPathFromNative('/repo'));
    mocks.searchPaths.mockResolvedValue(
      err({ type: 'index-not-ready', root: root.path, message: 'still building' })
    );

    await expect(
      searchFileSearchRoot({ searchPaths: mocks.searchPaths } as never, root, 'index')
    ).resolves.toEqual([]);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('logs operational search failures and returns no file hits', async () => {
    const root = hostFileRef(LOCAL_HOST_REF, hostPathFromNative('/repo'));
    mocks.searchPaths.mockResolvedValue(
      err({ type: 'io', root: root.path, message: 'database failed' })
    );

    await expect(
      searchFileSearchRoot({ searchPaths: mocks.searchPaths } as never, root, 'index')
    ).resolves.toEqual([]);
    expect(mocks.warn).toHaveBeenCalledOnce();
  });
});
