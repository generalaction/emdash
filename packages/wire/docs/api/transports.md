# Transports

A `WireTransport` is the protocol boundary:

```ts
type WireTransport = {
  post(message: WireMessage): void;
  onMessage(cb: (message: WireMessage) => void): Unsubscribe;
  onDisconnect(cb: () => void): Unsubscribe;
  onReconnect?(cb: () => void): Unsubscribe;
  onTerminalFailure?(cb: (error: unknown) => void): Unsubscribe;
  close?(): void;
};
```

The same `serve()`, `connect()`, and `client()` code works across every
transport. Only construction changes.

`onReconnect` is optional and fires whenever the transport establishes
connectivity, including the first time. Its presence marks the transport as
reconnect-capable: `connect()` then holds calls issued while disconnected until
the next reconnect or the call deadline, and re-attaches live topics after each
reconnect; replicas then force a fresh snapshot. Transports without it fail
calls immediately while disconnected. `onTerminalFailure` fires once when the
transport gives up permanently; `connect()` rejects all held and future calls
with a `WireError('DISCONNECTED')` carrying the cause. `close()` releases
listeners registered by the adapter. It closes the underlying channel only when
the adapter owns a closeable channel, such as a `MessagePort`.

## Memory

`memoryTransportPair()` creates paired in-process transports for tests and
examples:

```ts
const pair = memoryTransportPair();
serve(pair.right, controller);

const contractClient = client(api, connect(pair.left));
```

`pair.disconnect()` disconnects both sides. Each endpoint also exposes `close()`,
which aliases the pair disconnect for test cleanup.

`left` and `right` are the two ends of one duplex channel, not semantic roles.
Posting on `left` delivers to listeners registered on `right`, and posting on
`right` delivers to listeners registered on `left`. This mirrors
`MessageChannel`'s `port1`/`port2`: tests commonly call `serve(pair.right, ...)`
and `connect(pair.left)`, but the opposite assignment is equally valid.

## DOM MessagePort

`domPortTransport(port)` adapts browser `MessagePort` objects:

```ts
const channel = new MessageChannel();
serve(domPortTransport(channel.port1), controller);

const connection = connect(domPortTransport(channel.port2));
```

The adapter calls `port.start?.()` and listens for `message` and `close` events.
`close()` removes those listeners and calls `port.close?.()`.

## Electron Windows

`exposeWireToWindows()` serves one controller to many Electron renderer windows
using `MessageChannelMain`-style ports:

```ts
const stop = exposeWireToWindows(
  {
    ipcMain,
    createMessageChannel: () => new MessageChannelMain(),
  },
  controller,
  { channel: 'wire' }
);
```

The renderer asks for a port, then waits for the browser-side transfer:

```ts
await requestWirePort({ ipcRenderer, window }, { channel: 'wire' });
const port = await awaitWirePort(window, { channel: 'wire' });
const contractClient = client(api, connect(domPortTransport(port as MessagePort)));
```

Opening a new port for the same `webContents.id` closes the old one. Naturally
closed ports are removed from the session map. Internally, the helper uses
`createWireSessionHub(controller)`, so session teardown also closes the transport.

## Node Streams

`streamTransport(input, output)` frames messages as newline-delimited JSON. It is
useful for subprocess, stdio, and SSH-style boundaries:

```ts
const transport = streamTransport(child.stdout, child.stdin);
const contractClient = client(api, connect(transport));
```

Malformed frames are ignored. `close`, `end`, and `error` on the readable side
trigger disconnect listeners. `close()` stops parsing and clears local listeners;
it does not close the readable or writable streams because those streams are owned
by the caller.

## Replaceable

`replaceableTransport()` keeps one stable transport identity while its owner installs and
detaches physical channels:

```ts
const transport = replaceableTransport();
const stableClient = client(api, connect(transport));

transport.install(await openRemoteTransport());
```

It never opens or retries a channel itself: the owner decides when and how to reconnect.
Applications that require a handshake should open the candidate, run the handshake against it,
dispose the temporary logical `Connection`, and only then install the candidate:

```ts
const candidate = await openRemoteTransport();
const handshakeConnection = connect(candidate);
try {
  const result = await client(api, handshakeConnection).initialize({ version: PROTOCOL_VERSION });
  if (!result.success) throw new ProtocolMismatchError(result.error);
} catch (error) {
  candidate.close?.();
  throw error;
} finally {
  handshakeConnection.dispose();
}
transport.install(candidate);
```

This ordering guarantees that held calls and live-topic reattachments cannot
overtake an application handshake. Wire itself remains version-agnostic; the
application owns the handshake contract and permanent-error classification.

The replaceable transport does not queue messages. `post()` while no channel is
installed throws a `WireError('DISCONNECTED')`; robustness is owned entirely by
`connect()`, which holds calls issued while disconnected until the next reconnect
or the call deadline.

`install()` retires and closes the previous channel, then fires `onReconnect`,
including for the first channel. `Connection` listens for that signal to flush held
calls and re-issue active `attach` requests; replicas refresh their snapshots after
reattach. `detach()` closes the current channel and notifies disconnect listeners; the
same happens when the channel disconnects or a post on it fails, except that an
oversized message fails alone. `close()` detaches, fires `onTerminalFailure`, and
clears listeners.

## Composition Notes

Electron window exposure returns an async cleanup function. Await it when tearing
down a runtime host so session hubs and controllers finish disposal before the
worker or window bridge is replaced.

Transport composition is ordinary function wrapping, so order matters when
stacking adapters around `replaceableTransport()`. For semantic telemetry (one
event per logical call, snapshot, attachment, cancellation, resync, or mutation
dedupe), attach a `WireInstrumentation`; see
[observability](../observability.md).
