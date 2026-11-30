# Live States and Protocol

Live states are reactive JSON state containers. A server owns authoritative
state, emits ordered Immer patches, and clients apply those patches locally.
When a client detects a gap, it refetches a snapshot and resumes from the new
generation.

## Protocol Terms

The shared protocol lives in `src/live/protocol`.

- `LiveSnapshot<T>` is the full state at a cursor:
  `{ generation, sequence, timestamp, data }`.
- `LiveUpdate` is an ordered delta:
  `{ generation, baseSequence, sequence, timestamp, delta, mutationIds? }`.
- `LiveCursor` is `{ generation, sequence }` and identifies a point in a live
  state stream.
- `LiveSource` is the common server-side shape consumed by the API layer:
  `snapshot()` plus `subscribe(cb)`.

`generation` changes when the server calls `reseed()`. `sequence` increments for
each effective patch in a generation. `baseSequence` must equal the client's
current sequence; otherwise the client has missed an update and resyncs from
`snapshot()`.

## Server

`LiveStateSource<T>` owns one authoritative state object. Mutate it with
`produce()`, not by mutating the original object:

```ts
const server = new LiveStateSource<TaskListState>(
  {
    tasks: [{ id: 'task-1', title: 'Read the plan', done: false }],
    filter: 'all',
  },
  1000
);

const cursor = server.produce(
  (draft) => {
    draft.tasks.push({ id: 'task-2', title: 'Apply the first patch', done: false });
  },
  { mutationIds: ['example-add-task'] }
);
```

`produce()` returns the cursor containing the change. If the mutator is a no-op,
no update is emitted and the current cursor is returned. `snapshot()` deep
clones the current state. `reseed(next?)` replaces the generation, resets
sequence to `0`, optionally replaces state, and forces clients to resync on the
next observed update.

## Consumers

Consumers normally reach live states through a live model contract. Use the
contract client when you only need protocol access:

```ts
const model = contractClient.conversation.state({ sessionId }, 'state');
const snapshot = await model.snapshot();
const detach = await model.attach((update) => {
  console.log(update.delta);
});
```

Wrap that live state client handle in `createLiveModelReplicaCache()` when a process wants local
state, mutation settling, ref counting, or a downstream `LiveSource`; see
[replicas](./replicas.md#model-replicas).

The package also has low-level protocol followers internally. They consume
snapshots and ordered updates. Every owner is expected to seed a follower once after attaching:
updates that arrive before that first `seed()` are held (bounded) and replayed on it, and those
the snapshot already covers are skipped. If a replica's own first snapshot fails, times out or is
cancelled, its follower needs a resync instead: the next update starts it, or it starts at once
when updates are already held. Followers resync when:

- more updates arrive before `seed()` than the hold bound allows (reported as
  `update-before-seed`), or an update arrives after a resync gave up before any seed.
- `generation` differs from the local generation.
- `baseSequence` differs from the local sequence.
- Immer patch application throws.
- schema validation fails in non-production builds.

The reported resync reasons are `generation`, `sequence-gap`, `patch-failed`,
and `validation`.

A peer can be an untrusted remote host, and `JSON.parse` and structured clone keep a
`"__proto__"` key as an ordinary own key, which legitimate data may contain (a file,
environment variable or header with that name). Every Wire `StateStore` therefore applies
patches with own-property semantics through `applyPatchesSafely()`
(`src/live/state/patch-safety.ts`): paths are followed through own properties of plain objects
and arrays only, and keys are defined rather than assigned. A `__proto__` key in a patch or
snapshot is kept as inert data and never reaches a prototype. What cannot be applied as data
fails the whole batch with `UnsafePatchError` and is reported as a `patch-failed` resync: a
malformed delta, a path through a key the data does not own, an array index that is not a
canonical integer in range, or a write into something other than a plain object or array.
Custom stores must keep the same semantics; Immer's `applyPatches` does not for patch values.

Isolation rule: once an update or snapshot is applied, nothing the producer, the transport or
another subscriber holds shares mutable structure with a replica's state, on every transport
and in production mode (where Immer does not freeze). An update may be kept by reference only
when it is delivered to exactly one consumer that applies it immediately; everything else is
copied before any consumer can touch it. The mechanism, in `src/api/ownership.ts`:

- A transport that deserializes every message (stream, ports, Electron) or copies it (the
  memory transport copies at `post`, as a serializing transport would) marks a received update
  as the receiver's private copy, but only when it has a single listener. Port transports
  dispatch through one native listener, so a message is marked at most once.
- Wherever an update would reach more than one reader or be kept for later, the mark is revoked
  before any reader runs: `connect()` when a topic has more than one subscriber, the follower
  when it holds an update during a resync, and a replica that re-publishes updates to its own
  subscribers. Each reader then copies from an object nobody keeps.
- The materializer takes a mark once and keeps those values; anything unmarked is copied with
  `clonePlainData` first, including updates that never crossed a transport (a direct
  `LiveSource.subscribe`, a worker channel, a transport added later). Forgetting to mark costs
  a copy, never isolation.
- Snapshots are always copied once by the materializer; stores keep that copy.

Updates passed to `LiveSource.subscribe` callbacks are read-only. The applier never mutates a
patch value or published state; it copies a container before writing into it.

A refused update is handled inside the resync episode:

- Outside an episode, the first refused update in a row refetches at once. From the second in a
  row, the episode it starts first waits on the `onResyncFailed` policy, as after a failed
  refetch, so a peer that answers every resync with another unappliable update gets refetches at
  the policy's pace, not its own. The attempt number keeps counting across episodes while
  refusals continue.
- While held updates are replayed on a fresh snapshot, a refusal fails that attempt: the
  replica is not reported fresh, and the loop goes round again under the policy. It never stops
  while holding. While the peer is in such a streak (no update applied since its last refused
  one), a replay it stops with a gap counts as a failed attempt too.
- Whenever a replay stops (gap, generation change, refusal), what is still held is discarded:
  it all arrived before the next refetch is requested, so that snapshot covers it. A peer that
  floods frames during a resync therefore costs one refetch, not one per frame.
- A give-up ends the episode exactly like a failed refetch: not holding, waiters rejected, stale
  until the next trigger.

Refusal backoffs and refetch retries are the follower's one retry timer. A refetch retry ends at
once on `invalidate()`, a reattach, `refresh()` or a full hold buffer. A refusal backoff ends
early only on `refresh()` (a local request) or dispose: everything that reaches `invalidate()`
during a backoff can come from the peer (a hold-buffer overflow, a topic-gap frame, and, through
the same callback, a reattach), so it re-arms the resync and the wait continues. An applied
update resets the refusal count, and a refetch that starts clears a pending refusal backoff.
Waits are logged as `wire <label> peer keeps sending updates that cannot be applied`.
`assignDraft()` (diff publishing) reads and writes own properties only, and replaces an object
that carries an own `__proto__` key as a whole.

Every follower is constructed with a required resync failure policy that
decides what happens when the snapshot refetch itself fails. Wire ships two
canned policies: `resyncRetry({ schedule? })` retries on a bounded backoff
until success or dispose, and `resyncMarkStale()` gives up while keeping
staleness observable (`stale` on the client) until the next update or reattach
triggers a fresh attempt. Production replicas use `resyncRetry`. Every failure
fires the `resyncFailed` instrumentation event. `refresh()` resolves only when
the follower is fresh: concurrent calls coalesce onto the in-flight resync and
a trigger arriving mid-reseed re-runs the loop before resolution. Disposing a
follower-based client rejects all of its pending waiters — including
wait-forever waiters (`timeoutMs <= 0`) — with a disposed error.

## Cursor and Mutation Waiters

`waitForCursor(cursor, timeoutMs?)` resolves when the client has reached a
cursor. `waitForMutation(mutationId, timeoutMs?)` resolves when an applied update
contains the mutation id, or when a seed/resync lands because the snapshot is
authoritative.

These waiters are used by mutation settling; see [mutations](./mutations.md).

See [../../examples/state-kernel/client.ts](../../examples/state-kernel/client.ts)
for an end-to-end example.
