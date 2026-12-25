# Workspace Server Client Connection

This document describes the target desktop-to-workspace-server connection model.
Only macOS and Linux remotes are in scope for this design.

## Topology

```mermaid
flowchart LR
  subgraph desktop [Desktop Main Process]
    replaceable[replaceableTransport]
    local[Local Unix socket connector]
    sshManager[SshConnectionManager]
    proxy[SshClientProxy]
  end
  subgraph host [Workspace Host]
    socket["Unix socket ~/.emdash/workspace-server/run/workspace.sock"]
    hub[createWireSessionHub]
    controller[workspaceWireContract controller]
    runtimes["required core runtime subprocesses"]
  end
  replaceable --> local
  local --> socket
  replaceable --> sshManager
  sshManager --> proxy
  proxy -->|"openssh_forwardOutStreamLocal"| socket
  socket --> hub
  hub --> controller
  controller --> runtimes
```

The workspace server daemon listens on a Unix domain socket. The socket lives in
a user-owned directory with mode `0700`; SSH authentication plus filesystem
permissions form the access boundary. Desktop clients do not connect to a TCP
port on the remote host.

`serve --socket` is the daemon serving mode. `serve --stdio` serves the same
wire controller over stdin/stdout and exists as a test and debugging harness.

The daemon runs every core runtime in a required supervised subprocess in both socket and stdio
modes. Clients reach ACP, agent config, automations, conversations, file search, files, Git,
resource usage, terminals, TUI agents, and the workspace registry through the corresponding
aggregate client domains. Live state, jobs, event streams,
mutations, terminal logs, and file blob channels all use the same reconnectable workspace wire
connection.

## Desktop Utility Shape

The desktop keeps one replaceable workspace-server transport per active host target.
The SSH connection manager owns credential resolution and exposes the current proxy. Each
connection attempt opens the configured Unix socket through that proxy, performs the
wire handshake, then installs the initialized stream in the replaceable transport.

## Handshake and Readiness Invariants

Each connection attempt owns one physical stream and performs the `initialize`
handshake before installing it in `replaceableTransport`. Therefore:

1. `initialize` is the first workspace-server procedure on every candidate stream.
2. A compatible response records the negotiated feature level and daemon identity.
3. Only then is the candidate installed and reconnect announced.
4. `connect()` reattaches live topics after that reconnect notification.
5. An incompatible response closes the candidate, fails the attempt, and stops retries.

The temporary handshake `Connection` is disposed without closing a successful
candidate. The stable outer `Connection` is the only connection that remains
subscribed after readiness.

## Failure Semantics

- SSH connection drops: the streamlocal channel closes, `streamTransport` emits
  disconnect, and the transport's owner opens and installs a replacement.
- SSH reconnects: `SshConnectionManager.connect(connectionId)` reuses or waits
  for the managed SSH connection using the existing credential resolution.
- Workspace daemon restarts: the next attempt reopens the Unix socket, initializes the
  new daemon generation, and exposes its new `daemonId` only after negotiation.
- Live attachments: `connect()` observes `onReconnect` from
  `replaceableTransport` after initialization, re-attaches topics, and replicas
  resync from fresh snapshots.
- Pending calls: in-flight calls reject with `DISCONNECTED`; callers decide
  whether procedure retries are safe. Live model mutations can use mutation IDs
  and retry options.
- Calls made while disconnected: `replaceableTransport` does not queue messages.
  `connect()` holds calls until the next reconnect or the call deadline, up to
  `maxHeldCalls`.
- Protocol mismatch: `initialize` returns a typed `Result` error with `action:
  'upgrade-client' | 'upgrade-server'`. The owner treats it as permanent,
  surfaces the error and invalidates the cache entry. The future update
  flow should route `upgrade-server` into workspace-server self-update.

## Server Modes

Socket mode:

```bash
emdash-workspace-server serve --socket
emdash-workspace-server serve --socket ~/.emdash/workspace-server/run/workspace.sock
```

The server ensures the socket directory exists, probes before unlinking stale
socket files, and serves each accepted `net.Socket` through
`createWireSessionHub`.

Daemon lifecycle:

```bash
emdash-workspace-server start
emdash-workspace-server status
emdash-workspace-server stop
```

Lifecycle commands use socket mode by default. They derive sidecar files from
the socket path so custom paths remain self-contained:

```text
~/.emdash/workspace-server/run/workspace.sock
~/.emdash/workspace-server/run/workspace.sock.pid
~/.emdash/workspace-server/run/workspace.sock.lock
~/.emdash/workspace-server/run/workspace.sock.log
~/.emdash/workspace-server/state/
```

`start` probes the socket first, acquires the lock, spawns `serve --socket` as a
detached process when needed, and waits for `health` to succeed. `stop` reads the
pid file and sends `SIGTERM`, relying on the daemon signal handlers to dispose
the socket server and unlink the socket file. `status` connects to the socket and
calls `health`.

## ACP Session IDs

ACP `start` and `resume` return `{ sessionId }` directly to the desktop client
through the workspace wire connection. The desktop side should persist the
returned session id when remote ACP session resume is wired.

Stdio mode:

```bash
emdash-workspace-server serve --stdio
```

Stdio mode must not write logs to stdout because stdout is the wire protocol
channel. It is intended for local integration tests and manual debugging, not as
the production SSH transport.

## Related Docs

- `apps/workspace-server/docs/daemon.md`
- `packages/wire/docs/api/serving.md`
- `packages/wire/docs/api/transports.md`
- `packages/wire/docs/runtime/lifecycle.md`
- `packages/wire/docs/runtime/workers.md`
