import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { encodeResourceUri, hostFileRef } from '@emdash/core/primitives/path/api';
import type { RuntimeResolveError } from '@emdash/core/services/runtime-broker/api';
import { err, ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import type { LiveSource } from '@emdash/wire/rpc';
import { encodeTopic, isDownloadFileOpenResult, WireError } from '@emdash/wire/rpc';
import { cell, flushStateTurn, snapshot } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { filesWireContract } from '../api';
import { createFilesWireController, gitContentModel, mirrorGitContent } from './wire-controller';

const remoteHost = hostRef('remote', 'ssh-2');

describe('createFilesWireController', () => {
  it('decodes the URI and routes each fs procedure to the host it names', async () => {
    const exists = vi.fn(async () => ok({ exists: true }));
    const client = vi.fn(async () => ok({ files: { fs: { exists } } }));
    const controller = createFilesWireController({ runtimes: { client } as never });

    await expect(
      controller.call('fs.exists', { uri: uriFor(LOCAL_HOST_REF, '/repo/a.txt') })
    ).resolves.toEqual(ok({ exists: true }));
    expect(client).toHaveBeenLastCalledWith(LOCAL_HOST_REF);
    expect(exists).toHaveBeenLastCalledWith({ path: hostPathFromNative('/repo/a.txt') }, {});

    await expect(
      controller.call('fs.exists', { uri: uriFor(remoteHost, '/home/dev/b.txt') })
    ).resolves.toEqual(ok({ exists: true }));
    expect(client).toHaveBeenLastCalledWith(remoteHost);
    expect(exists).toHaveBeenLastCalledWith({ path: hostPathFromNative('/home/dev/b.txt') }, {});
  });

  it('resolves the decoded host for each attached content state', async () => {
    const source = liveSource({ kind: 'text', content: 'test' });
    const state = vi.fn(() => ({ asLiveSource: () => source }));
    const client = vi.fn(async () => ok({ files: { content: { state } } }));
    const controller = createFilesWireController({ runtimes: { client } as never });
    const key = { uri: uriFor(remoteHost, '/home/dev/README.md'), source: 'disk' as const };
    const topic = encodeTopic(filesWireContract.content.states.content.id, key);

    const lease = controller.acquireLive(topic);
    await expect(lease?.ready()).resolves.toBe(source);
    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(state).toHaveBeenCalledWith(
      { path: hostPathFromNative('/home/dev/README.md') },
      'content'
    );

    await lease?.release();
  });

  it('resolves the decoded root host for a folder listing', async () => {
    const source = liveSource({ status: 'ready', entries: {} });
    const state = vi.fn(() => ({ asLiveSource: () => source }));
    const client = vi.fn(async () => ok({ files: { listing: { state } } }));
    const controller = createFilesWireController({ runtimes: { client } as never });
    const key = { root: uriFor(remoteHost, '/home/dev/project'), path: 'src' };
    const topic = encodeTopic(filesWireContract.listing.states.listing.id, key);

    const lease = controller.acquireLive(topic);
    await expect(lease?.ready()).resolves.toBe(source);
    expect(client).toHaveBeenCalledWith(remoteHost);
    expect(state).toHaveBeenCalledWith(
      { root: hostPathFromNative('/home/dev/project'), path: 'src' },
      'listing'
    );

    await lease?.release();
  });

  it('forwards fs writes with decoded absolute targets', async () => {
    const createDirectory = vi.fn(async () => ok(undefined));
    const deleteEntry = vi.fn(async () => ok(undefined));
    const rename = vi.fn(async () => ok(undefined));
    const client = vi.fn(async () =>
      ok({ files: { fs: { createDirectory, delete: deleteEntry, rename } } })
    );
    const controller = createFilesWireController({ runtimes: { client } as never });

    await expect(
      controller.call('fs.createDirectory', {
        uri: uriFor(LOCAL_HOST_REF, '/repo/new-dir'),
      })
    ).resolves.toEqual(ok(undefined));
    expect(createDirectory).toHaveBeenCalledWith({ path: hostPathFromNative('/repo/new-dir') }, {});

    await expect(
      controller.call('fs.delete', {
        uri: uriFor(LOCAL_HOST_REF, '/repo/new-dir'),
        recursive: true,
      })
    ).resolves.toEqual(ok(undefined));
    expect(deleteEntry).toHaveBeenCalledWith(
      { path: hostPathFromNative('/repo/new-dir'), recursive: true },
      {}
    );

    await expect(
      controller.call('fs.rename', {
        from: uriFor(LOCAL_HOST_REF, '/repo/a.txt'),
        to: uriFor(LOCAL_HOST_REF, '/repo/b.txt'),
      })
    ).resolves.toEqual(ok(undefined));
    expect(rename).toHaveBeenCalledWith(
      { from: hostPathFromNative('/repo/a.txt'), to: hostPathFromNative('/repo/b.txt') },
      {}
    );
  });

  it('passes the downloaded byte stream through', async () => {
    const chunks = async function* () {
      yield new Uint8Array([1, 2, 3]);
    };
    const readBytes = vi.fn(async () =>
      ok({
        meta: {
          name: 'image.png',
          mimeType: 'image/png',
          truncated: false,
          totalSize: 3,
          etag: 'etag-1',
        },
        chunks,
      })
    );
    const controller = createFilesWireController({
      runtimes: { client: async () => ok({ files: { fs: { readBytes } } }) } as never,
    });

    const result = await controller.call('fs.readBytes', {
      uri: uriFor(LOCAL_HOST_REF, '/repo/image.png'),
    });

    expect(isDownloadFileOpenResult(result)).toBe(true);
    if (!isDownloadFileOpenResult(result)) throw new Error('Expected a download source');
    const received: number[] = [];
    for await (const chunk of result.data.source as AsyncIterable<Uint8Array>) {
      received.push(...chunk);
    }
    expect(received).toEqual([1, 2, 3]);
    expect(result.data.meta).toMatchObject({ name: 'image.png', mimeType: 'image/png' });
  });

  it('rejects content writes for git-ref sources without resolving any runtime', async () => {
    const client = vi.fn();
    const controller = createFilesWireController({ runtimes: { client } as never });

    await expect(
      controller.call('content.write', {
        key: { uri: uriFor(LOCAL_HOST_REF, '/repo/a.txt'), source: { ref: { kind: 'head' } } },
        input: { content: 'must not land', precondition: { kind: 'overwrite' } },
        mutationId: 'mutation-git-1',
      })
    ).resolves.toMatchObject({
      success: false,
      error: { type: 'permission-denied', path: '/repo/a.txt' },
    });
    expect(client).not.toHaveBeenCalled();
  });

  it('returns RuntimeResolveError from fallible procedures and mutations', async () => {
    const resolveError: RuntimeResolveError = {
      type: 'host-unavailable',
      host: LOCAL_HOST_REF,
      reason: 'runtime-unavailable',
      message: 'Runtime unavailable',
    };
    const controller = createFilesWireController({
      runtimes: { client: async () => err(resolveError) } as never,
    });
    const uri = uriFor(LOCAL_HOST_REF, '/repo/README.md');

    await expect(controller.call('fs.exists', { uri })).resolves.toEqual(err(resolveError));
    await expect(controller.call('fs.readBytes', { uri })).resolves.toEqual(err(resolveError));
    await expect(controller.call('fs.delete', { uri })).resolves.toEqual(err(resolveError));
    await expect(
      controller.call('fs.rename', { from: uri, to: uriFor(LOCAL_HOST_REF, '/repo/x.md') })
    ).resolves.toEqual(err(resolveError));
    await expect(
      controller.call('content.write', {
        key: { uri, source: 'disk' },
        input: { content: 'updated', precondition: { kind: 'overwrite' } },
        mutationId: 'mutation-1',
      })
    ).resolves.toEqual(err(resolveError));
  });
});

function uriFor(host: Parameters<typeof hostFileRef>[0], path: string) {
  return encodeResourceUri(hostFileRef(host, hostPathFromNative(path)));
}

function liveSource(data: unknown): LiveSource {
  return {
    snapshot: async () => ({ generation: 1, sequence: 0, timestamp: 0, data }),
    subscribe: () => () => {},
  };
}

describe('gitContentModel', () => {
  const path = 'big.txt' as never;
  const text = { kind: 'text', oid: 'abc', byteSize: 2, content: 'hi' } as never;

  it('shows content the host cannot send in one piece as too large, not the last value', () => {
    const error = new WireError('TOO_LARGE', "Wire live value 'x' is too large to send");
    expect(gitContentModel({ status: 'error', value: text, error }, path)).toEqual({
      kind: 'too-large',
      path,
      byteSize: 0,
      limit: 0,
    });
  });

  it('keeps the last value for other errors and maps live values', () => {
    const error = new WireError('DISCONNECTED', 'gone');
    expect(gitContentModel({ status: 'error', value: text, error }, path)).toMatchObject({
      kind: 'text',
      content: 'hi',
    });
    expect(gitContentModel({ status: 'live', value: text }, path)).toMatchObject({ kind: 'text' });
  });
});

describe('mirrorGitContent', () => {
  it('turns a TOO_LARGE error into a live too-large value and recovers with the next value', async () => {
    const scope = createScope({ label: 'test' });
    const upstream = cell<unknown>(undefined);
    const path = 'big.txt' as never;
    const view = mirrorGitContent(upstream as never, path, scope);
    upstream.set({ kind: 'text', oid: 'a', byteSize: 2, content: 'hi' }, { status: 'live' });
    flushStateTurn();
    expect(snapshot(view)).toMatchObject({
      status: 'live',
      value: { kind: 'text', content: 'hi' },
    });
    const tooLarge = new WireError('TOO_LARGE', "Wire live value 'x' is too large to send");
    upstream.set(snapshot(upstream).value, { status: 'error', error: tooLarge });
    flushStateTurn();
    expect(snapshot(view)).toMatchObject({ status: 'live', value: { kind: 'too-large', path } });
    upstream.set({ kind: 'text', oid: 'b', byteSize: 3, content: 'hi!' }, { status: 'live' });
    flushStateTurn();
    expect(snapshot(view)).toMatchObject({
      status: 'live',
      value: { kind: 'text', content: 'hi!' },
    });
    const other = new WireError('DISCONNECTED', 'gone');
    upstream.set(snapshot(upstream).value, { status: 'error', error: other });
    flushStateTurn();
    expect(snapshot(view)).toMatchObject({ status: 'error', error: other });
    await scope.dispose();
  });
});
