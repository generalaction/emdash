# Workers

A worker is a named, process-hosted `WireComponent` owned by a `WireWorkerHost`.
The host creates logical workers and returns a stable typed client from readiness. Internally, each worker has one
slot that owns readiness, supervision, reconnects, graceful shutdown, and process generations.
Low-level spawners create exactly one process generation.

See [Components](./components.md) for the authored component shape, local creation examples,
dependency requirements, and testing guidance. This page focuses on process supervision.

## Layers

```mermaid
flowchart LR
  App["Application composition"] --> Host["WireWorkerHost"]
  Host --> Slot["Internal worker slot"]
  Slot --> Link["Internal worker link"]
  Slot --> Spawner["WorkerProcessSpawner"]
  Spawner --> Process["WorkerProcess"]
  Process --> Runner["runWireComponentWorker"]
  Runner --> Controller["Component Controller"]
  Host --> Deps["Explicit dependency channels"]
```

- `WireWorkerHost` is a process ownership boundary. Composition roots inject a
  `WorkerProcessSpawner`, logger, clock, and defaults.
- The internal worker slot is the only multi-generation state machine. It keeps one stable
  connection/client while child processes restart underneath it; it is not an author-facing API.
- `WorkerProcessSpawner` is platform-specific and creates one generation. Use
  `childProcessSpawner()` from `@emdash/wire/worker/node` for Node child
  processes.
- `runWireComponentWorker(component)` is the child-side IPC bridge. It bootstraps typed config,
  connects explicit dependency clients, creates the component, serves its controller, and signals
  readiness.

## Parent Side

```ts
import { createWireWorkerHost } from '@emdash/wire/worker';
import { childProcessSpawner } from '@emdash/wire/worker/node';
import { createScope } from '@emdash/shared/concurrency';
import { counterComponent } from './component';
import { workerPath } from './worker-manifest';

const scope = createScope({ label: 'main' });
const host = createWireWorkerHost({
  scope,
  processSpawner: childProcessSpawner(),
});

const worker = host.create(counterComponent, {
  name: 'counter',
  executable: workerPath('counter'),
  dependencies: {},
  config: {},
});

const client = await worker.ready();
await client.increment(undefined);
await host.dispose();
```

`worker.ready()` starts the process, waits for the child ready signal, and returns the stable
typed client. The pending worker intentionally exposes no public client.

Startup and exposure are explicit composition-site decisions. For eager startup, await
`worker.ready()` under an owning scope or call `host.spawn(component, options)` to get the client. For Electron
windows, compose a forwarding controller and use `exposeWireToWindows()` with a `beforeOpen` hook
that awaits `worker.ready()`.

## Supervision

- While a worker restarts or is stopped, new calls are held until it is ready again or their deadline
  passes. Calls already sent to the lost process reject with `DISCONNECTED`.
- A failed generation is retried on the `supervision.schedule`. A generation that stayed ready for
  `stableResetMs` (60 s by default) starts the schedule over, so only crash loops exhaust it.
- When the schedule is exhausted, the process exits cleanly, or it misses its ready deadline, the
  worker enters `failed`. Held and later calls then reject at once with `DISCONNECTED` and the failure
  as `cause`, whatever their deadline.
- A client of a failed worker stays failed. Calling `ready()` again starts the worker over and returns
  a new client; `queuedClient(..., { retryReadinessOnFailure: true })` does this after failed startups.

## Child Side

```ts
import { runWireComponentWorker } from '@emdash/wire/worker';
import { counterComponent } from './component';

void runWireComponentWorker(counterComponent);
```

The child helper resolves the parent IPC channel, requests bootstrap config and dependency channels,
serves framed runtime wire messages, sends the ready signal after the component controller is
installed, disposes the child scope on shutdown/disconnect, and exits with code `1` if creation
fails. It also exits with code `1` when the component reports an unrecoverable failure through
`fatal(error)`. The worker slot treats that exit like any other failed generation: it disconnects the
old transport and applies the configured supervision schedule before starting a fresh process.
