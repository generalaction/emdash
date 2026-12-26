# ACP Runtime Architecture

The ACP runtime is the domain service that serves the ACP API contract. It owns
the host-scoped dependencies needed to run provider ACP sessions, but it should
not mix cross-session routing with per-session state projection.

## Ownership

- `AcpRuntime` is the composition root. It wires the ACP API contract to shared
  ports, the resource-cached connection source, and the session manager.
- `SessionManager` is the conversation directory and cross-conversation coordinator. It owns the
  handle map, suspended-intent index, process-close fan-out, lifecycle-chassis wiring, and the
  composition of the router, materializer, and list projector. Activity tracking, idle sweeping,
  intent persistence, lifecycle reports, and eviction sequencing remain delegated to the shared
  session-lifecycle chassis (`packages/core/src/services/session-lifecycle/`). Its explicit
  `inspect()` seam exposes identifier-only lifecycle snapshots for deterministic ownership and leak
  assertions without revealing the directory maps.
- `ConversationHandle` is the aggregate root for one conversation. It owns the wake descriptor,
  desired configuration, retained presentation snapshot, conversation-lifetime projection,
  explicit lifecycle state and epoch, current `SessionRecord`, activation snapshot construction,
  and its single-key `LifecycleCell`. Descriptor and retained-presentation changes write through one
  intent-persistence seam, while killed/disposed state and the epoch invalidate stale asynchronous
  materialization and command work before directory removal.
- `LifecycleCell` provides coalesced starts, leases, interrupt-before-drain teardown, and bounded
  draining for one handle. The multi-key `LifecycleRegistry` remains available to other runtimes.
- `SessionMaterializer` is stateless. It acquires a connection, loads or creates the provider
  session, creates the record's machine-state binding, applies retained configuration and mode, and
  returns a `SessionRecord` for the handle to adopt. Provisional loading registration and replay
  setup share one cleanup path so failures cannot leave routing residue.
- `SessionRouter` owns ACP `sessionId` routing and one scoped provisional load route per process
  generation. The materializer serializes `loadSession` handshakes for each generation. A load
  routes only its requested id (ACP replays on it); an unknown id is never adopted by a loading
  conversation, and an update never changes a conversation's session id (#3602). While any
  `newSession` on a process is unanswered, updates on unknown ids are held (bounded); each answer
  claims the ones on its id, right after the response, and the rest are dropped once none is
  pending. `newSession` takes no lock. Other unknown or stale updates are dropped rather than
  retained across activations; generation invalidation drops provisional and registered routes. Its maps stay private; identifier-only queries support
  lifecycle leak assertions.
  `SessionsListProjector` composes live handle summaries with lightweight suspended-intent rows.
- `SessionCell` owns one live activation: the state machine, transcript reducer, permission broker,
  prompt queue effects, turn quiescence, and whether the provider's config catalog is pending or
  ready. It does not own the conversation-lifetime projection or retained rematerialization
  descriptor.
- The ACP connection source owns provider processes through `createResourceCache`.
  Cache identity includes provider, cwd, and an opaque fingerprint of the requested environment;
  the process route id stays provider/cwd plus generation and can host multiple ACP sessions with
  the same environment.
- Models under `packages/core/src/acp/models/` are the shared vocabulary for
  reducer output, live model state, and the public ACP API contract.
- Runtime implementation code lives under `packages/core/src/runtimes/acp/node/`; the portable
  contract and client models stay under `packages/core/src/runtimes/acp/api/`.
- The Node surface exports `createAcpComponent()`. App-owned worker entries call
  `runWireComponentWorker(createAcpComponent(...))`; `@emdash/core` does not export
  process bootstrap helpers.

```mermaid
flowchart TD
  subgraph api [ACP API]
    commands[Commands]
    liveModels[LiveModels]
    queries[Queries]
  end
  subgraph runtime [Runtime]
    root[AcpRuntime]
    manager[SessionManager Directory]
    router[SessionRouter]
    materializer[SessionMaterializer]
    intentIndex[Suspended Intent Index]
    listProjector[SessionsListProjector]
  end
  subgraph conversation [Conversation Aggregate]
    handle[ConversationHandle]
    lifecycle[LifecycleCell]
    projection[Conversation Projection]
  end
  subgraph session [Live Activation]
    record[SessionRecord]
    machine[SessionMachine]
    reducer[Transcript Reducer]
  end
  subgraph connection [Connection]
    source[ConnectionSource]
    ports[AgentPorts]
  end
  agent[ACP Agent]

  commands --> root --> manager --> handle
  manager --> intentIndex --> listProjector --> liveModels
  handle --> lifecycle --> materializer --> source --> agent
  materializer --> record --> machine
  agent --> ports --> router --> record
  record --> reducer --> handle --> projection --> liveModels
  handle --> listProjector
  reducer --> queries
```

## Command and Read Paths

Commands enter through the API and are routed by `AcpRuntime` to the
`SessionManager`. The manager locates or lazily creates a `ConversationHandle`; wake commands ask
the handle's lifecycle cell to ensure an activation and acquire the appropriate lease. Session
commands then reach the `SessionCell`, where the pure
`SessionMachine` decides whether the command is valid and emits effects for the
cell to interpret.

Provider updates move in the opposite direction. The connection handler receives
ACP callbacks, normalizes raw `SessionUpdate`s through the provider's enrich
hook, and asks the `SessionRouter` to resolve the owning conversation. The cell folds the event
through the reducer; its handle republishes the resulting activation snapshot through the
conversation-keyed projection.

The public API separates session startup from observation. Desktop resolves the authoritative
conversation configuration and provider environment. `attach` creates or refreshes the handle,
publishes its retained projection, and returns the runtime-owned provider session reference without
spawning a provider. After subscribing, the desktop calls `startSession` with `mode: 'resume' | 'fresh'`,
then reads history. The reference returned by attachment selects `fresh` for a never-started
Conversation and `resume` otherwise, even when the desktop's session reference has not converged.
Headless callers use the same `startSession` operation with their trusted descriptor.

`resume` uses the retained session reference; `fresh` skips loading it and uses `session/new`.
Concurrent starts coalesce through the handle's lifecycle cell. A fresh request cannot replace
an already-active session. `loadHistory` only reads available history and reports `unavailable`
while suspended; it does not activate a provider. `sendPrompt` may still wake a suspended session
as part of that explicit command. `setOption({ conversationId, configId, value })` updates a provider-native string
or boolean option without waking a suspended session.

`sendPrompt` (protocol 8) waits for activation and attachment validation, then acknowledges
once the live session accepts the prompt for dispatch or queuing. Its host-owned operation retains
the activation lease until execution finishes; a desktop disconnect does not cancel that work.
Startup/authentication failures are returned before acceptance. Provider failures after acceptance
are published through the existing session and transcript state. Callers that need completion
observe that state; the send acknowledgement no longer means the turn has finished.

The desktop subscribes before submission and refreshes both live snapshots and committed history
after reattachment, even when no active turn was observed before the outage. History reads are
fenced to the current attachment and retried after transient failure; a newly active turn defers
history replacement until its completion. The optimistic row shares the submission's client prompt
id, so history clears only the corresponding row and preserves newer submissions. A client
prompt id follows the existing queue and synthesized user transcript message so a lost acknowledgement
can be reconciled without matching text. Wire marks failures known to occur before posting as
"not-sent", including held-call overflow and cancellation or disposal before posting. This evidence
survives gateway forwarding, allowing the desktop to report rejection and restore the draft.
Failures without that evidence remain uncertain, and the desktop never resubmits the prompt. It
keeps the text in the saved draft, unseen in the composer, and reattaches. Once history has loaded
and a fresh read of the session state after it shows the prompt in neither the queue, the returned
prompts nor the transcript, the text goes back into the composer. History that is unavailable proves
nothing, so the prompt then stays uncertain. Provider-replayed history may
lack the correlation id after a worker restart; there, one more user message with the same text
than before the send counts as delivery.
This is not a durable outbox, and it fails toward showing text twice rather than losing it: a prompt
the host still has not accepted at that last read, or one uncertain when the chat closes, is back in
the composer even if it was delivered. No receipt journal or new persistence authority is introduced.
The changed acknowledgement semantics require protocol major 8. Older clients or servers must
upgrade through the existing protocol-incompatibility flow; there is no legacy sending fallback.

The handle persists an explicitly allowlisted, versioned intent containing provider/session
identity, cwd, desired model/mode/effort, and a bounded non-secret presentation snapshot.
An optional `unstarted` marker is affirmative evidence that automatic replacement is safe.
Before loading a saved provider session, the handle durably clears the marker: replay can reveal
history, so a worker crash or a subsequent failed write must leave the old pointer protected.
Only that uninterrupted attempt can use its prior untouched evidence to replace a precisely
identified missing session with no replayed history. Successful empty replay restores eligibility;
interrupted or uncertain replay leaves it disabled. Legacy intents without the marker are never
assumed empty. Before dispatching a prompt, the handle also durably clears the marker.

Provider creation and replay produce provisional state. The runtime writes a proposed pointer,
continuity marker, and retained presentation through the per-conversation FIFO queue before
adopting them or dispatching initial prompts. A failed write leaves the prior identity and
presentation intact. The synchronous commit callback runs before later background writes, whose
payloads are read at execution time so they cannot restore stale state. The file-backed store
likewise publishes its cache only after atomic file replacement; failed mutations cannot leak
into a subsequent write. Configuration and presentation writes use the same persistence queue.
Provider environment, MCP credentials, runtime endpoints, and unknown descriptor fields are never
persisted.
Initial prompt payloads remain in the owning Conversation configuration. Desktop supplies them on
attachment and startup even when a provider pointer exists; the runtime's durable
`initialQueueConsumed` marker decides whether to use them. Legacy intents without this marker are
treated as consumed. Fresh versus resume selects provider-session continuity only; both modes retain
known pending initial prompts, and only the dispatch commit consumes them. A pending queue with no
supplied payload fails explicitly rather than being silently discarded. Saving a provider pointer
does not consume the queue: startup first prepares the entire queue and completes replay/readiness
with prompt effects held, then durably consumes the
queue and protects the session before releasing dispatch. Preparation or persistence failure leaves
the queue retryable, including after worker restart. The dispatch commit is conservative: a crash
after it can leave delivery uncertain and must not automatically resend the initial queue. This
does not make accepted live queues durable or introduce a prompt outbox.
Prompts the agent exited without getting, which the runtime hands back to the composer, are the
one exception: the handle writes them to the intent under `heldPrompts` as soon as the set
changes, and to a suspended intent, so quitting before the composer takes them back loses
nothing. Only the fields the composer restores are written (visible text and attachment
references); hidden context such as linked issue bodies and draft review comments stays in
memory. A write is acknowledged only after it succeeds, and quitting retries a failed removal,
so a restart cannot resurrect a prompt the composer already took back. Prompts still queued while
the agent runs are not written, because teardown delivers them.
The runtime reports provider session identity and resume outcomes through the host conversation
index. Interactive callers therefore never persist lifecycle response data themselves.

Parsed transcript and raw ACP log exports are live-activation reads. They never wake a suspended
conversation because the raw log is activation-local and a post-wake export would describe the
replay rather than the evicted process.

## Permissions

Chat sessions use the provider's native permission/access mode. Every permission request that
reaches Emdash remains interactive; the permission broker never automatically chooses an option.
Pending requests are cancelled on teardown. There is no separate ACP auto-approval setting or command.

TUI auto-approve remains a provider CLI launch setting, remembered per host/provider/transport.
New TUI automations default to false and require their own opt-in.

## Provider Configuration

Interactive chat configuration uses native `configOptions` IDs and a generic string/boolean
option map. Known categories map to compact model/effort/mode controls; remaining options are also
available in the shared composer. No synthetic IDs or hardcoded ACP model catalogs are persisted.
There is one setter and one native options map throughout the renderer, Wire API, persisted
conversation configuration, and retained session intent. There are no dimension-specific setters,
legacy intent conversions, or fallbacks to `session/set_mode`. Providers without `configOptions`
run with their own defaults.

Materialization applies a selected model before validating dependent choices, and applies all
explicit options before releasing the initial prompt. A setter failure stops startup without clearing
preferences. Confirmed invalid choices fall back to provider defaults and are reported for conditional
cleanup. Pickers expose only provider choices; selecting a native default alias persists that alias.
Missing preferences leave the provider configuration untouched; there is no user reset to inheritance.
Active updates first succeed at the provider, then persist the conversation and interactive preference.
Once the requested option is accepted, it is saved even if reapplying another saved choice fails.
The setter returns those secondary failures alongside success so callers still persist the accepted
choice and can warn the user. Failed secondary choices remain saved for a later restoration attempt.

Successful live configuration carries an opaque discovery context. Main subscribes to configuration
only (not all session transcript streams) and updates the host-scoped advisory cache. Dormant or
failed sessions cannot replace this cache. See [settings ownership](settings.md) for record shapes,
creation behavior, and automation isolation.

## Transcript event ownership

The transcript reducer separates foreground content progression from asynchronous tool, agent,
and plan state. `event-routing.ts` resolves a tool's owning turn (including suppressed edit calls)
before opening a turn or materializing content. The owner index survives turn completion and is
reset with the parser on activation/replay. Child calls inherit their parent's owner. Provider
enrichment must preserve whether a specialized tool notification starts or updates a call via
`operation`; changing its presentation kind to `subagent` must not erase this distinction.

Only content transitions and new foreground root invocations close a content segment.
`content-stream.ts` owns both identity and reasoning finalization; `item-fold.ts` applies updates
without inferring content completion from notification arrival. Provider ids are opaque values in
a namespace separate from generated ordinals and roles. Reasoning continuation uses exact ids and
explicit segment ordinals, never prefix matching. Item ids remain deterministic across live and
replayed input, but consumers must treat them as opaque rather than parse their spelling.

Tool updates, plan revisions, and nested activity preserve the foreground stream even when they
materialize new rows. A late tool update amends its original turn and never opens a new agent turn.
SessionCell uses the same foreground classification for idle activity/quiescence. Background tool
rows remain running across foreground turn completion and settle from their own status updates.
A background agent settles from a late `subagent_update` that may carry only its `agentId`; the
reducer matches it to the launch row, and the cell's `AgentsChanged` count then releases
`isGenerating`, `canCancel`, and the prompt queue. Cancelling the parent still settles every
running agent as failed.

### Child sessions

The shared `initialize` handshake declares `clientCapabilities.subagents: {}` for every agent
(ACP subagents RFD; providers may add other capabilities through
`IAcpBehavior.clientCapabilities` but cannot override `subagents`). An agent that exposes
subagents reports each one as a child ACP session, announced by a `subagent_update` on its parent
before any child traffic; exposing them is optional for agents. Every rule below is decided by
identity (which conversation, which child session, which run), never by what was seen when.

**Binding.** `SessionRouter` binds a child id to the announcing connection generation and parent
conversation. Every entry point that receives a session id (session updates, permission requests,
`terminal/create`) resolves it through one lookup that checks child routes first. An announcement
naming an id already known on any connection is rejected and logged; a child is never rebound.
A root registration or a load naming a live child id on any connection is refused and logged.
Claude's agent ids are durable (the same id comes back on replay and on a SendMessage resume),
so teardown retires a conversation's child ids with the conversation that owned them: until that
conversation announces the id again (on any process owner, which reclaims it), traffic on it is
dropped and no other conversation may adopt it as a root or bind it as a child. At most 1024
retired ids are kept; beyond that the oldest is forgotten and becomes an unknown id again. No
entry point adopts an unknown id as a root; only a registration, a load's requested id or a
claimed `newSession` id becomes one, each through the same child-id refusal.

**Runs.** Claude Code starts every run of a child with a `session_message` from the parent whose
`messageId` is the call behind the run: the Agent call for a launch, the call that resumed it
(such as SendMessage) for a resume. A launch result that names the child (`agentId`) links it
too. Links only serve Stop (below); a child's transcript never depends on them. Codex sends no
launching call, so its children have no linked run.

**Child traffic.** Everything a child sends on its own session id goes to that child's
transcript (`SessionRouteTarget.onChildSessionUpdate`), unchanged and never to the parent's:
`SessionCell.subagents` (`SubagentTranscripts`, `api/reducer/subagent-transcripts.ts`) folds one
transcript per child with the same reducer as the conversation. A directed `session_message`
becomes a user message when the child received it (its task) and an assistant message when the
child sent it (its report). A parent a child's call names is kept only when it is one of the
child's own calls. A child's own `subagent_update` announces a nested child, which gets its own
route (parent: the child) and transcript. A child's open turn is committed when its parent
reports it `idle`. Replay clears the subagent transcripts; the agent replays every child.

Each conversation retains up to 256 child transcripts, including nested sessions. It drops the
oldest eligible child by first appearance, after replay completes when loading. Running children
and ancestors of retained descendants can keep the count above the limit. The router keeps child
routes for the activation, so resumed output, permissions, terminals and Stop still reach an
evicted child. A ready subagent with a null transcript has lost its history and keeps its footer
metadata. Its next run starts a fresh transcript and reuses its model and thinking level.

**Parent row.** The parent's reducer turns each `subagent_update` into one `subagent-session`
item (`api/models/turns/subagents.ts`), placed where the child was announced (the active turn, or
the latest turn between turns) and patched in place by later updates: title, description, run
state (`running`, `requires_action`, `idle`, `unknown`), the outcome of its last run (from the
`idle` stop reason) and its start and end times. A running child counts as a running background
agent until it reports `idle`. An agent that also reports the child as a launch tool call that
names it (`agentId`) keeps that row instead, and the announcement only settles it.

**Wire.** The `subagent` live model (key `{ conversationId, sessionId }`) serves a child as a
read-only `SessionState` (its transcript position; generating while its run is open), its own
config (`config`: model, thinking level) and its row in the announcing transcript (`info`), and
`loadHistory` with `subagentSessionId` pages its committed turns. The desktop opens a child in a
read-only `acp-subagent` tab from its row; where the composer would be, the tab shows the
agent icon, model, thinking level and run time; closing the conversation's tab closes
its subagent tabs. This changed the transcript item union, so it is protocol 13.0.

**Permissions.** A child's permission request goes to the owning conversation's permission UI
and is answered on the same request, even when the child last reported `idle` (a resumed child
can ask before its `running` update). It is cancelled only while a Stop's claim covers the
child's current run. A forged child id from another connection has no route and is cancelled.

**Stop.** The router numbers each tool call the parent reports, per conversation (bounded).
`SessionManager.cancel` asks the router, synchronously and before anything is awaited, to record
the current high-water mark and claim every active child of the conversation not claimed yet;
it sends their `session/cancel` alongside the parent's, whatever the parent's returns. A run
linked later is cancelled at once if its call is at or below the latest mark, so a child
announced after Stop for a call that existed at Stop is cancelled, and a child launched by a
later call (a queued prompt, an agent-initiated turn) never is. Cancels are counted per run: a
claim records its Stop's mark, and a run linked after the claim whose call is at or below that
mark is the claimed run (the adapter can report a resumed child `running` before the message that
links the run), so it gets no second cancel. A newer run, `idle`, or route removal clears the
claim; a linked run that becomes active again is checked against the latest mark. Each claim has
a token: a failed child cancel releases only its own claim, so a later Stop can retry it without
touching a newer claim. Work after an await checks that the session record is still the
conversation's current one. A child that is never tied to a call is covered only if it was
announced before the Stop.

**Teardown.** Unregistering a conversation removes its child routes, call numbers and marks.
The provider's `forgetSession` hook is called with the session's ACP session id and conversation
id, so the Claude transform drops that session's remembered agent titles. On Stop and when the
process closes, the parent settles every running agent as failed; a running child (including one
left `unknown`) is ended as `idle` with stop reason `cancelled`, which settles its row (shown as
stopped) and commits its transcript. Tearing a session down then publishes each open subagent
view one last time: not generating, with its row's open run shown as `unknown`.

Only `running` and `requires_action` count as a child's activity in the router; `unknown` (which
codex-acp reports for children that already went idle) never makes a finished child active again,
so a later Stop does not claim it. A row announced during a replay is marked `replayed`: its
times are when it was replayed, so clients show no run time for it.
The required session `transcript` field contains the coherent active turn and history position;
it is explicitly `null` before activation, during replay, and while suspended. There is no separate
active-turn stream or session-level history-revision notification. Available history pages always
carry their generation, revision, and authoritative coverage; unavailable history is a separate
result variant. The desktop retains visible content while the transcript is unavailable and replaces
it atomically when the new generation's history arrives. The snapshot's `historyRevision` increments
when an already committed turn is amended, refreshing history independently of turn completion.
Plans remain session-scoped, with their transcript anchor in the turn
that first presented the plan; an idle plan notification alone does not start a turn.

For partial provider replay, an update-only call can be recovered within an existing active turn,
without ending its content. When idle, unmatched tool notifications are retained in a bounded
128-event window until a call start or parent establishes ownership; older unmatched notifications
are evicted. This fallback cannot infer ownership absent provider evidence. No status notification
alone is treated as proof of a new foreground turn.

Committed history, live turns, and pending submissions have separate ownership. The desktop
installs history with `history.replace`, which preserves the independently observed live turn
unless that same turn is now committed; `history.seed` remains an explicit transcript reset. Initial history reads are fenced to the
attachment just like subsequent refreshes. A missing history page never establishes that a
restored conversation is empty. Pending rows reconcile against the matching `promptId` in their
own conversation's active or committed turns, even without a mounted view; switching the view
between conversations never acknowledges or removes a submission.

## Suspension and Rematerialization

The public identity is always `conversationId`; provider process activations are internal. A
retained conversation keeps its wake descriptor and presentation after its live `SessionCell` is
evicted. The presentation separates desired configuration from last-known provider catalogs, MCP
summaries, usage, and observation time. During one runtime generation, its handle and projection
move between `closed`, `suspended`, `materializing`, and `active`; suspended and materializing
projections keep controls visible and prompt submission enabled while clearing activation-local
queues, permissions, terminals, active turns, plans, and agents.

While a rematerialized session's provider config catalog is pending, the handle projects the
retained catalog to avoid transiently removing its controls. A ready catalog atomically replaces
all retained model, effort, mode, and collaboration-mode groups; explicit empty or unsupported
groups are authoritative and must not fall back to retained values. Successful `newSession` and
`loadSession` handshakes end the pending phase. A catalog in the response supersedes earlier
configuration notifications, including when the response explicitly gives `[]` or `null`. If the
response omits the catalog, use the last catalog received on this activation, or an empty catalog
if none arrived. Available commands have a separate readiness lifecycle and are retained
independently while materialization is pending.

On worker boot, every valid persisted intent is restored only as a lightweight suspended index row;
the worker never starts a provider from disk. The first desktop `attach` hydrates a handle using a
trusted fresh descriptor and publishes the retained presentation. Terminating an index-only entry
deletes its intent without starting a provider. Legacy or over-broad intents are parsed through a
restricted migration and rewritten in the safe schema.

A conversation can be deleted or opened while reconcile runs, so the intents it read may be out of
date. It neither indexes nor rewrites a conversation deleted or opened since the read. A delete waits
for a rewrite already in progress before it removes the intent, and cancels an `attach` or
`startSession` that is still waiting for reconcile.

`startSession` and `sendPrompt` materialize a suspended activation.
Mode, model, and effort changes update desired state and persist without waking when suspended or
materializing; the latest revision is applied after load and before the first queued prompt. Other
reads, exports, callbacks, cancellation, permission resolution, and queued-prompt edits never wake
one. Restoration always tries the saved provider session first. Only a provider-confirmed missing
session whose persisted `unstarted` marker remains true may fall back to `newSession`, within the
same conversation. Partial replay revokes that permission before a failure is returned. Other
failed or unsupported loads preserve the saved pointer. A missing session with unknown or used
history returns `session_not_found`; the desktop offers both explicit retry (after correcting the
provider context) and a fresh bootstrap of the same Conversation. Both use the same `startSession`
operation, choosing `resume` for retry or `fresh` for explicit replacement. A fresh replacement
retains the draft and desired configuration and never replays the previous initial prompt. Initial
queued prompts are still delivered on the first fresh start of a new Conversation. The old pointer
remains intact if creation fails, and a successful replacement is persisted before startup succeeds.
Lifecycle reports publish the replacement through the existing Conversation index. There is no
session-id failure cache.
An unavailable history page is not proof of an empty conversation; callers retain existing
transcripts, and first loads with unknown history expose an error instead of the new-chat state.
Provider restoration errors require explicit
retry. Provisional replay revisions are not committed history changes and do not schedule history
refresh. A failed restoration also clears refresh requests queued during that attempt. Transient
history-read failures receive at most five retries with exponential backoff capped at 15 seconds,
then expose an explicit retry action while retaining the transcript.

Provider replay reconstructs committed history internally. While the session is replaying, its
public projection exposes no active turn, so partial historical messages cannot briefly enter and
leave the live renderer. A successful load publishes any rebound provider session identity; a
failed or unsupported load preserves the original identity unless the untouched-session exception
above applies. Failures log the original serialized exception.

Unsupported saved selections are removed only after replay finalization, initial prompt queuing,
and route registration succeed. Until then, desired settings remain intact in memory and in the
saved intent so a failed restoration can retry them. Removal applies only to the validated value;
a newer user selection must survive. Supported settings still reach the provider before queued
prompts start.

Provider close acknowledgement is part of teardown. The conversation retains a pending close
across the bounded teardown timeout; subsequent activation must await it or return a recovery
error. A rejected close can be retried, while an outstanding close is never duplicated. If the
provider connection generation has gone away, the old close no longer blocks restoration on a
new connection. Cancellation still starts promptly before waiting for closure and lease drainage.

Materialization is server-side and coalesced by the handle's lifecycle cell. A prompt submitted
while materializing joins that activation and dispatches once after the latest desired configuration
has been applied. Eviction, termination, and runtime disposal abort pending materialization and
interrupt the cell and provider session before waiting for leases, then continue after a bounded
drain timeout if a provider does not settle. Process-close callbacks carry a connection generation
so a stale process cannot suspend sessions on its replacement.

An active option change runs in the lifecycle cell's queue, so later prompts wait for it, and so does
teardown. The agent may never answer one, so every `session/set_config_option` call has a time limit:
a requested change and the options reapplied after it share one that ends before Wire callers give up.
Stop and eviction give an unanswered call the drain timeout and then end it; delete and disposal end
it at once. An ended or timed-out change fails with `set_config_failed` and is not saved. If the agent
answers a timed-out change later, the live session shows the configuration it reports.

Provider close acknowledgement is part of teardown. The conversation handle retains a close barrier
across a bounded timeout; subsequent activation attempts must wait for that same close, retry a
rejected close, or establish that its connection generation no longer exists. A timeout alone never
permits reuse of the closing session. Cancellation still starts before lease draining. Restoration
logs include conversation/session identity and a bounded, redacted JSON-RPC explanation when the
provider puts it in error data rather than the generic error message.

## Process Hosting

Desktop-local ACP and workspace-server ACP both register logical workers through
`WireWorkerHost` and use the Node `childProcessSpawner()` by default. The child
process entry calls `runWireComponentWorker(createAcpComponent(...))`, which constructs
`AcpRuntime`, a machine-scoped `AgentPluginHost`, and `ChildAcpProcessHost`.
Attachment operations come from the injected conversations runtime. Host executable resolution comes
from the injected `HostDependencies` resolver contract; ACP does not construct a dependency manager or
keep a runtime-local executable cache. ACP-specific resources such as process handles, ACP ports,
terminal management, and session cells stay inside the ACP runtime. Each host
owns a worker manifest that maps the ACP worker id to the emitted child-process entry path for that
host's build.

The conversations runtime owns attachment storage for ACP and TUI; the workspace registry owns
shell uploads. Both use the shared attachment store under the host's attachment root (currently
named `acp-attachments`). Each owner kind has one store instance in its sole writer worker.
Conversation and workspace workers share that root but own disjoint namespaces.

An attachment is a directory at `<conversations|workspaces>/<owner-id>/<attachment-id>/` containing
`metadata.json` and `content` with a sanitized extension. The store writes metadata and streams bytes
into a private directory under `.staging/<owner-kind>/`, closes the files, then publishes the whole
directory with one rename on the same filesystem. There is no separate authoritative index to commit.
Reads validate the attachment id and metadata, derive the content path, and stream bytes from disk.

At worker startup, the store removes abandoned staging only within that worker's owner-kind namespace.
All operations await the same initialization promise, so cleanup cannot race new uploads or run again
while they are active. A process exit before publication leaves reclaimable staging; an exit after
publication leaves complete, addressable metadata and bytes. This guarantees atomic visibility across
worker exits, not power-loss durability. A crash after publication but before the response may leave
an unused committed attachment, retained until explicit deletion or owner deletion.

Desktop draft mementos may reference attachment bytes that do not appear in a transcript. Published
attachments therefore have no age-based or transcript-based expiry. Owner deletion performs best-effort
cleanup, serialized against publication; workspace deactivation retains attachments. The earlier
development layout with an owner-wide index is not read or migrated; its published bytes are left
untouched until owner deletion. Existing development attachments must be uploaded again to retrieve
them through the attachment APIs after upgrading.

Desktop composes the ACP client and renderer exposure in
`apps/emdash-desktop/src/main/gateway/desktop-workers.ts`. The raw stable worker client is consumed
by typed desktop Wire controllers and by headless runtime services; renderer clients receive the
smaller conversations contract. `WireWorkerHost` itself does not own client decoration, startup
policy, or renderer exposure.

The concrete plugin registry is injected by each host entry (`emdash-desktop` and
`workspace-server`) rather than imported by `@emdash/core/runtimes`; this keeps runtime
from depending back on `@emdash/plugins` while still letting plugin resolution be
owned by the runtime composition root.

Desktop relies on Electron's `child_process.fork` behavior, which runs children
with `ELECTRON_RUN_AS_NODE`. The packaged app must keep the `RunAsNode` fuse
enabled while this fork model is used. The wire package has no utility-process
spawner, so disabling that fuse (for example for macOS hardening) needs one first.

ACP terminal callbacks execute as client-hosted sibling processes rather than operating-system
children of the provider process. Their environment therefore starts from the provider process's
resolved spawn environment, then applies command-specific variables from the ACP request.

## Models and Protocol Versioning

The ACP API contract should reference the schemas in `packages/core/src/acp/models/`
instead of maintaining duplicate workspace-server schemas. This means wire-facing
model changes are protocol changes. Follow the workspace-server compatibility
rules:

- Add optional fields for backward-compatible minor changes.
- Treat required field changes, removals, renames, and incompatible union changes
  as major protocol changes.
- Keep wire envelopes such as history pages, terminal output stream events, and
  runtime errors in the ACP API layer because they are transport framing, not
  domain models.

Protocol 11 replaces `launch` with `startSession` and its required `resume`/`fresh` mode, returns
the current provider reference from attachment, makes history reads non-waking, and adds the
`session_not_found` error variant. TUI also renames `start` to `startSession` to use the same
operation name. These are breaking changes, including a closed error-union change for older clients.
ACP resource-not-found errors must identify the requested session; provider-specific evidence (such
as Codex's missing-rollout response wrapped in
`-32603`) is recognized by the plugin's `isSessionNotFound` hook. Generic internal errors and missing
files are not evidence that conversation history is gone.
