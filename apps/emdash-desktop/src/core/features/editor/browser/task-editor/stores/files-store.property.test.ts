// Law: for every sequence of disk changes, folder reloads (overlapping or not) and expand/collapse,
// once all reloads settle every listed folder shows exactly what its last reload read from disk.
// Guards: 6a0bbd955e (#3039) preserve trailing forced directory loads. The fixed code
//   (treeHydrationScheduler, activeForcedDirectoryLoadPaths) no longer exists; this guards the same
//   obligation on the rewritten Wire-backed store: the mutation re-adds the fix's removed lines in
//   refreshFolder (track the folder while its reload runs; drop a reload asked for meanwhile).
import { listingEntryKey, type FolderListing } from '@emdash/core/runtimes/files/api';
import { ok } from '@emdash/shared';
import { defineContract } from '@emdash/wire/rpc';
import { cell, expose, type Cell } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import fc from 'fast-check';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { filesWireContract } from '@core/features/files/api';
import { FilesStore } from './files-store';

const wireClient = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => wireClient.current,
}));

const ROOT = '/repo';
// Folders always exist; only the files inside them change on disk.
const FOLDERS = ['', 'a', 'a/b', 'c'] as const;
type Folder = (typeof FOLDERS)[number];
const SUBFOLDERS: Record<Folder, readonly string[]> = {
  '': ['a', 'c'],
  a: ['b'],
  'a/b': [],
  c: [],
};
const FILE_NAMES = ['x', 'y', '__proto__', 'constructor'] as const;

/** Files on disk per folder, sorted for comparison. */
type Disk = Map<Folder, ReadonlySet<string>>;

function snapshotOf(disk: Disk, folder: Folder): string[] {
  return [...(disk.get(folder) ?? [])].sort();
}

function listingOf(folder: Folder, files: readonly string[]): FolderListing {
  const entries: Record<string, { kind: 'file' | 'directory' }> = {};
  for (const name of SUBFOLDERS[folder]) entries[listingEntryKey(name)] = { kind: 'directory' };
  for (const name of files) entries[listingEntryKey(name)] = { kind: 'file' };
  return { status: 'ready', entries } as FolderListing;
}

/**
 * A host that reads the folder when a reload arrives and publishes it after a delay the test
 * controls; delayed reloads publish in arrival order.
 */
function createHost() {
  const disk: Disk = new Map(FOLDERS.map((folder) => [folder, new Set<string>()]));
  const cells = new Map<string, Cell<FolderListing>>();
  // What each folder's listing showed when the store first listed it.
  const firstListed = new Map<string, string[]>();
  const delayed: Array<() => void> = [];
  let reloadsReceived = 0;
  const cellFor = (path: string) => {
    let existing = cells.get(path);
    if (!existing) {
      const files = snapshotOf(disk, path as Folder);
      firstListed.set(path, files);
      existing = cell(listingOf(path as Folder, files));
      cells.set(path, existing);
    }
    return existing;
  };
  const provider = expose(
    filesWireContract.listing,
    { listing: async (key) => cellFor(key.path) },
    {
      mutations: {
        refresh: async (context) => {
          reloadsReceived += 1;
          const path = context.key.path as Folder;
          const read = listingOf(path, snapshotOf(disk, path));
          const target = cellFor(path);
          await new Promise<void>((resolve) => delayed.push(resolve));
          const revision = target.set(read, { mutationIds: [context.mutationId] });
          await context.observed('listing', revision);
          return ok(undefined);
        },
      },
      publish: { listing: 'diff' },
    }
  );
  const wire = createTestWire(defineContract({ listing: filesWireContract.listing }), {
    listing: provider,
  });
  wireClient.current = { ...wire.client, fs: {} };
  return {
    disk,
    firstListed,
    reloadsReceived: () => reloadsReceived,
    releaseDelayed: () => {
      for (const resolve of delayed.splice(0)) resolve();
    },
    hasDelayed: () => delayed.length > 0,
  };
}

type Host = ReturnType<typeof createHost>;

const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

/**
 * Drains microtasks (the in-memory Wire transport delivers with queueMicrotask) until `done`
 * holds or the budget runs out. No timers: the store's own timers are faked per run.
 */
async function drain(done: () => boolean = () => false, ticks = 200): Promise<void> {
  for (let tick = 0; tick < ticks && !done(); tick += 1) await Promise.resolve();
}

type Model = {
  expanded: Set<string>;
  /** Files each folder must show after every reload settled: as read by its last reload. */
  reloaded: Map<Folder, string[]>;
  reloadsSent: number;
};
type Real = { store: FilesStore; host: Host; pending: Array<Promise<unknown>> };

function absolute(folder: Folder): string {
  return folder ? `${ROOT}/${folder}` : ROOT;
}

class ToggleFile implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly folder: Folder,
    readonly name: string
  ) {}
  check = () => true;
  async run(_model: Model, real: Real): Promise<void> {
    const files = new Set(real.host.disk.get(this.folder));
    if (files.has(this.name)) files.delete(this.name);
    else files.add(this.name);
    real.host.disk.set(this.folder, files);
  }
  toString = () => `toggleFile(${JSON.stringify(this.folder)}, ${this.name})`;
}

class Reload implements fc.AsyncCommand<Model, Real> {
  constructor(readonly folder: Folder) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    model.reloaded.set(this.folder, snapshotOf(real.host.disk, this.folder));
    model.reloadsSent += 1;
    real.pending.push(real.store.retry(absolute(this.folder)));
    // Let the reload reach the host, so it reads the disk as it is now.
    await drain(() => real.host.reloadsReceived() >= model.reloadsSent);
  }
  toString = () => `reload(${JSON.stringify(this.folder)})`;
}

class ToggleExpanded implements fc.AsyncCommand<Model, Real> {
  constructor(readonly folder: Exclude<Folder, ''>) {}
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    const path = absolute(this.folder);
    if (model.expanded.has(path)) model.expanded.delete(path);
    else model.expanded.add(path);
    real.store.setExpandedPaths(model.expanded);
    await drain();
  }
  toString = () => `toggleExpanded(${JSON.stringify(this.folder)})`;
}

class Settle implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(model: Model, real: Real): Promise<void> {
    await settle(model, real);
  }
  toString = () => 'settle';
}

async function settle(model: Model, real: Real): Promise<void> {
  while (real.host.hasDelayed() || real.pending.length > 0) {
    real.host.releaseDelayed();
    const pending = real.pending.splice(0);
    await Promise.all(pending);
    await drain(() => !real.host.hasDelayed());
  }
  await drain();
  // Every folder the store shows lists what the host read for it last.
  for (const folder of FOLDERS) {
    if (!real.store.loadedPaths.has(absolute(folder))) continue;
    const expected = model.reloaded.get(folder) ?? real.host.firstListed.get(folder) ?? [];
    expect({ folder, files: shownFiles(real.store, folder) }).toEqual({ folder, files: expected });
  }
}

function shownFiles(store: FilesStore, folder: Folder): string[] {
  const parentId = folder === '' ? null : store.nodes.get(absolute(folder))?.id;
  if (parentId === undefined) return [];
  return (store.childrenById.get(parentId) ?? [])
    .filter((node) => node.type === 'file')
    .map((node) => node.name)
    .sort();
}

// The root is always listed, so most changes and reloads go there.
const folderArb = fc.oneof(
  { arbitrary: fc.constant<Folder>(''), weight: 3 },
  { arbitrary: fc.constantFrom(...FOLDERS), weight: 2 }
);
const toggleFileArb = fc
  .tuple(folderArb, fc.constantFrom(...FILE_NAMES))
  .map(([folder, name]) => new ToggleFile(folder, name));
const reloadArb = folderArb.map((folder) => new Reload(folder));
const commandsArb = fc.commands(
  [
    toggleFileArb,
    toggleFileArb,
    reloadArb,
    reloadArb,
    fc.constantFrom('a', 'a/b', 'c').map((folder) => new ToggleExpanded(folder)),
    fc.constant(new Settle()),
  ],
  { maxCommands: 25 }
);

describe('FilesStore model properties', () => {
  it(
    'for every sequence of disk changes, reloads (overlapping or not) and expand/collapse, once all reloads settle every listed folder shows exactly what its last reload read',
    async () => {
      onTestFinished(() => {
        vi.useRealTimers();
        wireClient.current = undefined;
      });
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          // The store's collapse-release timer never fires: no wall clock in this property.
          vi.useFakeTimers();
          const host = createHost();
          const store = new FilesStore('project-1', 'workspace-1', ROOT);
          try {
            await store.start();
            await drain(() => store.loadedPaths.has(ROOT));
            const model: Model = { expanded: new Set(), reloaded: new Map(), reloadsSent: 0 };
            const real: Real = { store, host, pending: [] };
            await fc.asyncModelRun(() => ({ model, real }), commands);
            await settle(model, real);
          } finally {
            store.dispose();
            vi.useRealTimers();
          }
        }),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    },
    timeout
  );
});
