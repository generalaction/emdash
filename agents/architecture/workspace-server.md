# Workspace Server

The Workspace Server (`apps/workspace-server/`) is a Node daemon that runs on a remote machine and exposes workspace runtimes (git, files, deps, ACP, …) to Emdash clients over the `@emdash/wire` protocol. Clients connect over an SSH-forwarded Unix socket; the daemon is independently lived and can be running when clients upgrade, downgrade, or are absent entirely.

The desktop client and managed installation flow live in
`apps/emdash-desktop/src/core/services/hosts/node/workspace-server/`. For an SSH host, the runtime
broker looks up a `HostService` through `Hosts` (`core/services/hosts/node/hosts.ts`) and asks
its `runtime` service for a client. `Hosts` owns identity replacement, aggregate state/events,
and lease rebinding. Each remote identity has one `HostService`
(`node/host-service.ts`), composing `connection`, `runtime`, and `server`. Server operations
are bound to that Host, with their own provisioning caches and operation queue. Retired identities
cannot publish into replacement state. Local workers remain owned by desktop runtime bootstrap.
`host.server` implements the `HostWorkspaceServer` interface directly through
`RemoteHostWorkspaceServer` (`node/remote-host-workspace-server.ts`). Its public methods take no
connection ID; its owner supplies the identity once. It owns the observable daemon state, one
operation queue, and one latest-version cache. Disposing its owner clears its observed state and
cancels active and queued operations.
The Host service coordinates the
per-Host `HostConnectionSupervisor` (ADR 0008), bounded SSH adapters, and workspace-server
provisioning. `ManagedHostConnection` owns leases, the runtime pin, and serialized persisted intent.
Its composed supervisor owns execution, health-check scheduling, and retry policy.
Its internal `HostRuntimeConnection` owns the stable Wire client, bounded channel opening and
initialization, candidate installation/cleanup, and physical-generation-bound health requests.
It reports disconnections and RPC timeouts to the supervisor without scheduling recovery.
Provisioning uses a one-shot
`WorkspaceServerDialer`; neither it nor the SSH manager schedules connection recovery. The broker
only resolves clients. Ordinary outages preserve logical identity; machine identity edits dispose it.

The public `HostConnection` port exposes read-only availability, `lease(owner)`, `pin()`, and
`disconnect()`. Pin and Disconnect return typed Results about intent registration/persistence;
they do not wait for connection establishment. Internal readiness and wake operations are separate.
Projects own a child-scope connection lease while automatic access is eligible, and dispose that
scope when access becomes ineligible. Observing state registers no intent; there is no demand-mode API.
`Hosts.lease(connectionId, owner)` follows identity replacement while its owner remains alive;
`host.connection.lease(owner)` belongs to that particular Host identity. Passive project observation
registers no lease. SSH-only access
remains independent of runtime pinning; restoring persisted SSH permission does not create a pin.
Availability is a kernel-derived projection, with a stable per-Host source that follows identity
replacement. Readiness waits require existing explicit runtime intent or scope-owned automatic
demand; they never acquire implicit demand. `host.runtime.waitUntilReady()` only observes;
explicit Connect/Retry registers a pin before waiting, capturing the same Host identity across both
steps. Wake hints go through `Hosts`, not runtime access. Health deadlines do not slide when serving
those waits.
Explicit server operations capture the supervisor's operation scope before queueing, so Disconnect
or identity replacement cancels both queued and active work. Failed/timed-out operations expose
manual recovery; successful Stop remains paused until an explicit runtime action.

`node/availability.ts` routes local/remote availability and exposes the shared Wire live model.
It owns no retry loop. `node/worker-host-availability.ts` owns readiness for adapter-managed
workers; production uses it only for desktop-local workers. A remote Host cannot fall back to
that local preparation path. The Host probe and provisioner each own a single Host's cached result
and current operation; cancelled work is fenced before continuing to another daemon action.

Managed Linux and macOS installations use `~/.emdash/workspace-server/` with immutable version
directories,
an atomic `current` symlink, staging and install-lock paths, and an explicitly selected socket under
`run/`. When the connection to a ready daemon is lost, the supervisor drops its cached target and
provisions again on its next attempt, so automatic recovery, Retry and Connect reach the same
start path as Restart. When no daemon answers, the installed version's manifest decides and nothing
is downgraded: a daemon on the desktop's protocol major (older or newer) is started with the current
launcher; one on a newer major is neither installed over nor started, and the Host blocks with
`protocol-upgrade-client` as for a running newer daemon; an older major or no installation installs
the matching version as before. A damaged installation is one with positive evidence: a `current`
link that fails validation, or a manifest read that ran and found the file missing, not a regular
file, over 16 KiB or not a manifest. It is repaired by installing, unless the installed version is
newer than the one this desktop installs: then nothing is replaced and the Host pauses with the
damaged message. A read that could not run (a 5 s timeout, a lost connection, a missing `sh` or
`head`, any other exit) fails only that attempt, which is retried; nothing is installed or started.
Both control-plane reads of the installation (`current` and the manifest) print their result inside
a fixed begin/end frame and only the frame is parsed, so output a login shell prints around a command
cannot change it; output without a complete frame is a failed read. A missing `sh`, `head` or
`readlink` pauses the Host with a message naming it. A daemon that does not answer the dial in time is running: it is never
started, restarted or replaced. Every automatic start counts, including one that installs or repairs
first: after 3 within 10 minutes the Host pauses for manual recovery with a message saying why. An
explicit Connect or Retry gets an attempt of its own, even if it lands while an attempt is awaiting
SSH, provisioning, the handshake, the SSH probe or its retry delay; that attempt verifies the daemon
again, its start is not counted, and it resets the bound, as do Install, Start, Restart and Update.
A successful Stop pauses automatic recovery; explicit actions resume it.
After a launcher succeeds or reports that its detached child has not answered yet, both paths
poll for a handshake from the installed version without starting it again. The operation deadline
or the supervisor's preparation timeout bounds that wait; losing SSH ends it. Probes spend no
automatic starts. If SSH interrupts the launch itself, reconnect may need one more launch because
the first command's result is unknown.
When the daemon must be installed or the user explicitly requests an update, the desktop downloads
the channel pointer for its protocol major, then downloads and executes that version's immutable
`apps/workspace-server/install.sh` on the remote with the selected version pinned. Canary desktops
fall back to the stable pointer when no canary pointer exists. The script detects the host OS and
architecture (glibc Linux on x64 or arm64, and Apple silicon macOS), pulls the matching artifact,
verifies its SHA-256 sidecar, and extracts it before `current` changes. It relies only on tools each
platform ships: GNU coreutils and tar on Linux, and BSD tar, `shasum`, and the artifact's own Node
runtime (for the atomic `current` rename) on macOS. Compatible same-major daemons remain installed until a future explicit update.
The desktop offers that update only when the channel pointer names a strictly newer SemVer artifact
version; equal and older pointer versions leave the running daemon alone.
`EMDASH_WORKSPACE_SERVER_ARTIFACTS_URL` overrides the install-script and artifact base URL for
development; the Docker remote dev setup publishes Linux builds to local minio and uses
`http://minio:9000/emdash-releases/workspace-server` so remote installation exercises the same
curl-based object-store path as production. Provisioning verifies that every successful install
selected the exact version named by the resolved channel pointer.

The contract lives in `packages/core/src/workspace-server/`, shared by the server and every client so TypeScript clients stay in sync at build time. Non-TypeScript clients (e.g. a future mobile app) use the negotiation handshake at runtime — compile-time sharing is a convenience, not the contract.

The daemon is the Electron-free equivalent of the desktop runtime host. Core execution runtimes are
required supervised child workers in both socket and stdio modes: ACP, agent config, automations,
conversations, file search, files, Git, host settings, resource usage, scripts, terminals, TUI
agents, and workspace registry. The filesystem watcher is also a worker because it is the shared
dependency for files, Git, file search, and the workspace registry. The workspace registry depends
on host settings and scripts: it owns the reactive project-config model, resolves lifecycle
commands and shell setup, and sends strict execution inputs to scripts. Automations starts last and
depends on the workspace registry: automation workspace activation flows through the registry's
`createWorkspace` and `activateWorkspace` verbs. Server startup fails if any required worker cannot
become ready; there are no unavailable-domain fallback implementations in the aggregate controller.
LSP and provider usage are optional in both hosts: each worker starts on its first request and is
excluded from required runtime readiness. Startup failures reject that domain's calls without blocking
other runtimes. Later requests can retry failed startup; concurrent requests share one readiness
attempt, and successful readiness remains cached.

Interactive TUI processes do not expire after an hour of silence. The worker and runtime use
the `always` lifecycle policy; explicit stop/delete and workspace teardown still release them.
Closing an output view only detaches that view. Activation uses the host's idempotent start/resume
path to reattach a surviving process or restore a lost process through its provider resume handle.
Ordinary transport recovery preserves the output cursor. A replacement process starts a fresh
output generation and terminal display; exact scrollback across process restarts is not promised.
Output sources remain stable while subscribed, including through explicit runtime eviction, and
unobserved evicted sources are released. A stopped process retains its bounded output until resume
or deletion. Late output from a disposed PTY cannot contaminate its replacement's output.

The parent mounts each complete runtime contract under `workspaceWireContract`. Aggregate
forwarding rebinds live endpoint definitions to their namespaced contract ids while retaining the
standalone worker client's upstream topic handles, and translates mutation cursor model ids to the
same aggregate namespace. Runtime-owned persistence lives below the workspace-server state
directory, including automation and file-search databases, session intents, ACP attachments, and
other runtime state. Repository and worktree placement is desktop-owned; the server reports its
structured home path and filesystem `PathProfile` through the files runtime and executes plans
containing absolute paths. The profile is optional on the wire so current clients remain compatible
with older same-major servers. Managed remote Windows hosts are rejected as unsupported before the
POSIX home, layout, installer, or daemon paths run.

Host dependencies are mounted under `workspaceWireContract.hostDependencies`.
The daemon parent owns one local `HostDependencies` component backed by a JSON-file
`KeyValueStore` under the workspace-server state directory and forwards only the narrow resolver
contract into process-spawning child runtimes. The full contract remains available to clients for
inspection, refresh, explicit PATH selection, and plugin-declared update commands. This keeps
workspace-server dependency state local to the remote host while preserving the same source and
selection model used by the desktop SQLite-backed component.

Port-forward inspection is mounted under `workspaceWireContract.portForwards`.
The daemon probes its own loopback interfaces and reports whether a requested
port is accepting connections on IPv4, IPv6, or both. Desktop clients can use
this as the wire control plane before opening a transport-native data stream for
preview traffic.

## Protocol Version

The wire contract is versioned with a single [semver](https://semver.org) string, defined in
[`packages/core/src/workspace-server/versions/index.ts`](../../packages/core/src/workspace-server/versions/index.ts):

```ts
export const PROTOCOL_VERSION = '13.9.0';
```

### What each component means

| Component | Meaning | Compatibility |
|-----------|---------|---------------|
| **major** | Breaking wire change — removed or retyped field, changed procedure name, changed framing | Incompatible across differing majors |
| **minor** | Additive, backward-compatible — new procedure, new optional field, new ignorable event kind | Compatible; negotiated feature level is `min(clientMinor, serverMinor)` |
| **patch** | No wire impact — bugfix, performance, internal refactor | Always compatible; informational only, ignored by negotiation |

**Compatibility rule**: same major implies compatible. On a major mismatch, the lower major is the stale side and determines the upgrade prompt.

## Behavior-Change and Versioning Rules

### When to bump minor (additive, non-breaking)

- Adding a new procedure.
- Adding an optional field to an existing request or response schema (must be `.optional()` or carry a default; never add a required field in a minor bump).
- Adding a new event kind to an event iterator output where old clients can safely ignore the unknown kind.
- Introducing opt-in behavior that is gated on `agreedMinor >= N` — the client checks `agreedMinor` and falls back gracefully when the server doesn't offer it.

### When to bump major (breaking)

- Removing or renaming a field, procedure, or error variant.
- Changing the type or semantics of an existing field.
- Changing how requests are framed or how errors are encoded on the wire.
- Adding an event kind that old clients **must** handle (rather than ignore).

### When to bump patch (no wire change)

- Fixing a bug that does not alter observable wire behavior.
- Internal performance or correctness improvements.

### Never do these

- Silently change the semantics of an existing call at the same version.
- Add a required field to an existing schema in a minor bump.
- Repurpose an existing field for a different meaning — add a new field and deprecate the old one.
- Remove a field or procedure without a major bump and a deprecation window.

`git.repository.fetchPrForReview` is deprecated in protocol 13. The desktop PR store uses
`git.repository.fetch` with a refspec. The workspace server continues to serve the old job until a
protocol major release can remove it after the deprecation window.

### Discriminated unions

The contract uses many discriminated unions (e.g. `GitPathInspection`, `GitStatusModel`, error unions). Adding a new variant is a **minor bump only if** old clients can safely ignore unknown variants with a default/fallback branch. If the client must handle the new variant to function correctly, it is a **major bump**.

### Schema parsing and unknown fields

Zod strips unknown keys on `.parse()` by default. This is the correct behavior for a tolerant reader: an old client receiving a new response silently ignores new fields. Do not rely on parse to preserve unknown fields if the value is forwarded elsewhere.

## Initialize Handshake

Every client must call `initialize` before using a new connection for workspace operations. `health`
is the only pre-initialization exception because daemon lifecycle probes use it to distinguish an
absent daemon from an incompatible one. Because the daemon is independently lived, `initialize`
must be re-called on every reconnect: the daemon may have changed versions between connections.

The Host supervisor treats initialization as a readiness barrier. A candidate stream is not
installed and live topics are not reattached until its `initialize` call succeeds. Remote calls
are not held for later delivery while disconnected. A protocol incompatibility blocks automatic
recovery and requires an explicit update; ordinary I/O failures retry with capped jittered backoff.
Resume/focus/online and periodic correlated Wire health checks validate existing evidence instead
of trusting a retained client object. Healthy SSH alone does not establish runtime usability.

### Request (client → server)

```ts
{
  protocolVersion: string;  // the client's PROTOCOL_VERSION
  client: {
    id: string;             // stable client identity for operation attribution
    appVersion: string;
  };
}
```

### Response (server → client)

```ts
{
  protocolVersion: string;  // the server's own PROTOCOL_VERSION
  agreedVersion: string;    // major.min(clientMinor, serverMinor).0
  agreedMinor: number;      // clients gate minor-guarded features on this
  server: {
    appVersion: string;
    daemonId: string;       // stable per-process identity, set at startup
    startedAt: number;      // Unix ms when the daemon started
  };
}
```

### Failure: protocol-incompatible

When majors differ, the fallible `initialize` procedure returns a typed error:

```ts
{
  type: 'protocol-incompatible';
  action: 'upgrade-client' | 'upgrade-server';
  clientProtocolVersion: string;
  serverProtocolVersion: string;
}
```

`action` is `'upgrade-client'` when the client major is lower (stale desktop app) and `'upgrade-server'` when the client major is higher (stale daemon). Use `protocolUpgradeMessage(action)` from `@emdash/core/workspace-server` to produce a consistent user-facing string.

### Negotiation flow

```mermaid
sequenceDiagram
  participant C as Client
  participant S as WorkspaceServer
  C->>S: initialize { protocolVersion, client }
  S->>S: negotiateProtocol(clientVersion, PROTOCOL_VERSION)
  alt same major
    S-->>C: ok { agreedVersion, agreedMinor, server }
    Note over C: gate minor-guarded features on agreedMinor
  else differing major
    S-->>C: err protocol-incompatible { action }
    Note over C: show protocolUpgradeMessage(action) to user
  end
```

### Gating a minor-guarded feature (example)

```ts
// Server introduces a new subscribe feature at protocol 1.1.0.
// Clients with agreedMinor >= 1 may call it; others fall back to polling.
const session = await connect(client);
if (session.agreedMinor >= 1) {
  // use git.worktree.subscribe
} else {
  // fall back to polling
}
```

The desktop forwards the read-only agent hook-status procedure to the selected host's
`agent-config` runtime. Local and remote runtimes expose the same procedure from the same build.

Minors in protocol 13, and what each introduced:

- **13.1**: `git.repository.deletePrRef`.
- **13.2**: an optional result on the `git.repository` `addRemote` mutation (`remoteAdded`,
  `remoteListRefreshed`, `refreshError`).
- **13.3**: optional provider environments on `agent-config` (`env` on hook status, auth refresh,
  login and the per-agent MCP list; `providerEnvs` on MCP save and both MCP removals) and the
  `refreshMcpServers` and `invalidateAuthStatus` procedures. A settings change only invalidates
  auth status; it never runs the agent CLI. Only the desktop main process fills these fields, from
  Settings; the renderer-facing `agents` and `mcp` contracts have no such fields.
- **13.4**: ACP cancel can require a matching turn ID, and queue edits acknowledge only a
  still-queued prompt. The desktop checks the current channel before either operation. A mixed
  select catalog is sent as groups for 13.3 readers. The picker unwraps only groups marked
  `ungrouped: true`, leaving provider groups, order and choice values intact.
- **13.5** adds optional `source` to `conversations.rename`. An explicit ACP `manual`
  rename protects the conversation title from `provider` projections at the host.
  Below 13.5 the desktop omits the field on the current channel. Untagged writes
  remain unconditional and clear protection, so every writer must support attribution.
  Existing titles remain eligible. A downgraded host can overwrite the title. On upgrade
  the private claim applies only if its digest still matches the stored title. An identical
  legacy write cannot be distinguished from an unchanged title.

- **13.6** adds optional `agentLinks` to catalog skills and an optional `notice` to
  `agent-config.removeSkill`. These fields report agent-folder links and cleanup failures while
  remaining compatible with 13.5 peers, which omit them. The
  `workspaceRegistry.createWorktree` input also accepts an optional `untrusted` marker. Against a
  13.5 server, a 13.6 client fails closed for `untrusted: true` and strips `untrusted: false`
  before dispatching.
- **13.7** adds `workspaceRegistry.approveTeamConfig` and `revokeTeamConfigApproval`, and an optional
  `teamConfig` on the project config state (see
  [Team Command Approval](./settings.md#team-command-approval)). A 13.7 server skips unapproved
  `.emdash.json` commands for every client, so a 13.6 desktop simply does not run them. Older servers
  run them without asking. Against one, the desktop reads the project config before `activateWorkspace`,
  `runScript`, `deactivateWorkspace`, `deleteWorkspace` and `deleteWorktree`, refuses the call if it
  would run team commands, and replaces a team `shellSetup` with the host default for new sessions.
  The refusal is a thrown `CONTRACT_MISMATCH`: callers that return a `Result` map it to a typed error
  (`isContractMismatch`), and the deletion sweep records it as a terminal stop until the user retries.
  Projects without team commands are unaffected. Two limits remain on servers below 13.7: the file can
  change between that read and the call, and automations scheduled on the server activate workspaces
  without the desktop. Updating the server closes both.
  Terminal and TUI starts still accept a `shellSetup` from the client; the desktop passes the value the
  same host's registry already gated.
- **13.8** adds optional `branch` to `workspaceRegistry.deleteWorktree`: the branch the desktop
  created the worktree with, for records that do not store it. A 13.8 server deletes only the branch
  the worktree was created with. Older servers delete whichever is checked out, so against them the
  desktop removes the worktree and keeps every branch.
- **13.9** adds `branchOnlyCommits` to the workspace git observations: the commits that deleting the
  checked-out branch would lose, which the delete confirmation shows. Older servers omit it, and the
  desktop then reads it as unobserved and shows no warning.

A server below 13.3 ignores the optional environment fields and cannot serve the two 13.3
procedures; against it the Settings → MCP list fails to load. The first release with protocol 13
is workspace server 0.1.18, at 13.3.0, so such servers are development builds.

## Key Files

| Path | Role |
|------|------|
| [`packages/core/src/workspace-server/versions/index.ts`](../../packages/core/src/workspace-server/versions/index.ts) | `PROTOCOL_VERSION`, `negotiateProtocol`, `protocolUpgradeMessage` |
| [`packages/core/src/workspace-server/releases.ts`](../../packages/core/src/workspace-server/releases.ts) | Release channels, pointer schema, strict artifact versions, and pointer paths |
| [`packages/core/src/workspace-server/wire/schemas.ts`](../../packages/core/src/workspace-server/wire/schemas.ts) | initialize/health schemas |
| [`packages/core/src/workspace-server/wire/contract.ts`](../../packages/core/src/workspace-server/wire/contract.ts) | aggregate control-plane and core-runtime wire contract |
| [`packages/core/src/workspace-server/port-forwards/contract.ts`](../../packages/core/src/workspace-server/port-forwards/contract.ts) | daemon-local preview port inspection contract |
| [`apps/workspace-server/src/api/controller.ts`](../../apps/workspace-server/src/api/controller.ts) | Server-side procedure and live-model handlers |
| [`apps/workspace-server/src/gateway/workspace-workers.ts`](../../apps/workspace-server/src/gateway/workspace-workers.ts) | required worker graph, runtime configuration, and dependency composition |
| [`apps/workspace-server/src/gateway/worker-manifest.ts`](../../apps/workspace-server/src/gateway/worker-manifest.ts) | shared Core and app-local packaged subprocess entries |
| [`apps/workspace-server/src/gateway/worker-paths.ts`](../../apps/workspace-server/src/gateway/worker-paths.ts) | packaged worker executable path resolution |
| [`apps/workspace-server/src/gateway/entries/`](../../apps/workspace-server/src/gateway/entries/) | plugin-injecting ACP, agent config, and TUI-agent worker entries |
| [`apps/workspace-server/src/index.ts`](../../apps/workspace-server/src/index.ts) | CLI and daemon entry point |
| [`apps/emdash-desktop/src/core/services/hosts/`](../../apps/emdash-desktop/src/core/services/hosts/) | Desktop orchestration and lifecycle policy for SSH hosts |
| [`apps/emdash-desktop/src/core/services/hosts/node/workspace-server/`](../../apps/emdash-desktop/src/core/services/hosts/node/workspace-server/) | Wire connection manager, hosted-script installer, daemon control, and provisioner |
| [`apps/workspace-server/install.sh`](../../apps/workspace-server/install.sh) | Remote platform detection and atomic pinned-artifact installation |
