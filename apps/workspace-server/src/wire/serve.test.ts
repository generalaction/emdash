import { once } from 'node:events';
import { mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { PROTOCOL_VERSION, workspaceWireContract } from '@emdash/core/workspace-server';
import { client as createClient, connect, streamTransport } from '@emdash/wire/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestWorkspaceWireController } from '../testing/controller';
import { serveSocket, type SocketServeHandle } from './serve-socket';
import { serveStdio } from './serve-stdio';

const handles: SocketServeHandle[] = [];
const disposers: Array<() => void> = [];

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  for (const handle of handles.splice(0)) await handle.dispose();
});

// POSIX-only: Node cannot listen on a filesystem Unix socket path on Windows (EACCES).
// The daemon targets Linux and macOS hosts.
describe.skipIf(process.platform === 'win32')('serveSocket', () => {
  it('serves the wire handshake over a Unix socket', async () => {
    const handle = await serveTestSocket();
    const connection = await connectToSocket(handle.socketPath);

    const result = await connection.client.initialize(initializeInput());

    expect(result).toMatchObject({
      success: true,
      data: { protocolVersion: PROTOCOL_VERSION },
    });
    connection.dispose();
  });

  it('serves multiple concurrent clients through one controller', async () => {
    const handle = await serveTestSocket();
    const first = await connectToSocket(handle.socketPath);
    const second = await connectToSocket(handle.socketPath);

    await expect(first.client.health(undefined)).resolves.toMatchObject({
      status: 'ok',
      protocolVersion: PROTOCOL_VERSION,
    });
    await expect(second.client.health(undefined)).resolves.toMatchObject({
      status: 'ok',
      protocolVersion: PROTOCOL_VERSION,
    });

    first.dispose();
    second.dispose();
  });

  it('replaces a stale socket file before listening', async () => {
    const socketPath = await tempSocketPath();
    await writeFile(socketPath, '');

    const handle = await serveSocket(createTestWorkspaceWireController(), { socketPath });
    handles.push(handle);
    const connection = await connectToSocket(handle.socketPath);

    await expect(connection.client.health(undefined)).resolves.toMatchObject({ status: 'ok' });
    connection.dispose();
  });

  it('rejects when the socket path cannot be bound', async () => {
    const socketPath = await tempSocketPath();
    // A dangling symlink is not seen as a stale socket, so listening itself fails.
    await symlink(`${socketPath}.missing`, socketPath);

    await expect(
      serveSocket(createTestWorkspaceWireController(), { socketPath })
    ).rejects.toMatchObject({ syscall: 'listen' });
  });

  it('unlinks the socket file on dispose', async () => {
    const handle = await serveTestSocket();
    const socketPath = handle.socketPath;

    await handle.dispose();
    handles.splice(handles.indexOf(handle), 1);

    await expect(connectToRawSocket(socketPath)).rejects.toThrow();
  });
});

describe('serveStdio', () => {
  it('serves the wire handshake over stdio streams', async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const disposeServer = serveStdio(createTestWorkspaceWireController(), {
      input: clientToServer,
      output: serverToClient,
    });
    disposers.push(disposeServer);

    const transport = streamTransport(serverToClient, clientToServer);
    disposers.push(() => transport.close?.());
    const wireClient = createClient(workspaceWireContract, connect(transport));

    const result = await wireClient.initialize(initializeInput());

    expect(result).toMatchObject({
      success: true,
      data: { protocolVersion: PROTOCOL_VERSION },
    });
  });

  it.each<[string, (streams: TestStdioStreams) => void]>([
    ['input end', ({ input }) => input.end()],
    ['input close', ({ input }) => input.destroy()],
    ['input error', ({ input }) => input.destroy(new Error('read failed'))],
    ['output close', ({ output }) => output.destroy()],
    ['output error', ({ output }) => output.destroy(new Error('write EPIPE'))],
  ])('reports a disconnect once on %s', async (_name, disconnect) => {
    const streams = createStdioStreams();
    const { onDisconnect } = serveTestStdio(streams);
    await settle();
    expect(onDisconnect).not.toHaveBeenCalled();

    disconnect(streams);
    await vi.waitFor(() => expect(onDisconnect).toHaveBeenCalledOnce());

    streams.input.destroy();
    streams.output.destroy();
    await settle();
    expect(onDisconnect).toHaveBeenCalledOnce();
  });

  it.each<[string, (streams: TestStdioStreams) => void]>([
    ['input ended', ({ input }) => input.resume().end()],
    ['input closed', ({ input }) => input.destroy()],
    ['output ended', ({ output }) => output.end()],
    ['output closed', ({ output }) => output.destroy()],
  ])('reports a disconnect that happened before serving: %s', async (_name, disconnect) => {
    const streams = createStdioStreams();
    disconnect(streams);
    await settle();

    const { onDisconnect } = serveTestStdio(streams);
    await settle();

    expect(onDisconnect).toHaveBeenCalledOnce();
  });

  it('does not report a disconnect after it was disposed', async () => {
    const streams = createStdioStreams();
    const { onDisconnect, dispose } = serveTestStdio(streams);

    dispose();
    streams.input.end();
    streams.output.destroy();
    await settle();

    expect(onDisconnect).not.toHaveBeenCalled();
  });
});

type TestStdioStreams = { input: PassThrough; output: PassThrough };

function createStdioStreams(): TestStdioStreams {
  return { input: new PassThrough(), output: new PassThrough() };
}

function serveTestStdio(streams: TestStdioStreams) {
  const onDisconnect = vi.fn();
  const dispose = serveStdio(createTestWorkspaceWireController(), { ...streams, onDisconnect });
  disposers.push(dispose);
  return { onDisconnect, dispose };
}

/** Lets pending stream events run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

async function serveTestSocket(): Promise<SocketServeHandle> {
  const handle = await serveSocket(createTestWorkspaceWireController(), {
    socketPath: await tempSocketPath(),
  });
  handles.push(handle);
  return handle;
}

function initializeInput() {
  return {
    protocolVersion: PROTOCOL_VERSION,
    client: { id: 'test-client', appVersion: 'test' },
  };
}

async function tempSocketPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'emdash-workspace-wire-'));
  return join(dir, 'workspace.sock');
}

async function connectToSocket(socketPath: string) {
  const socket = await connectToRawSocket(socketPath);
  const transport = streamTransport(socket, socket);
  return {
    client: createClient(workspaceWireContract, connect(transport)),
    dispose() {
      transport.close?.();
      socket.destroy();
    },
  };
}

async function connectToRawSocket(socketPath: string): Promise<Socket> {
  const socket = createConnection(socketPath);
  try {
    await once(socket, 'connect');
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
