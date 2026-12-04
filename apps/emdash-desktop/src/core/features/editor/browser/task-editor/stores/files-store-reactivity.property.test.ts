// Law: while a MobX reaction observes FilesStore.nodes, after any sequence of folder listings
// becoming ready, changing, or failing, the observed value converges, with no other trigger, to
// exactly the children of every ready folder reachable from the root through ready, listed
// folders.
//
// Covers a regression caught before release: cea418a9f0 (#1764, a subfolder's children that
// loaded after the tree's last refresh never re-rendered it).
import { listingEntryKey, type FolderListing } from '@emdash/core/runtimes/files/api';
import { ok } from '@emdash/shared';
import { defineContract } from '@emdash/wire/rpc';
import { cell, expose, type Cell } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import fc from 'fast-check';
import { autorun } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filesWireContract } from '@core/features/files/api';
import { FilesStore } from './files-store';

const wireClient = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => wireClient.current,
}));

const WORKSPACE = '/repo';

// The fixed tree shape. Each folder's listing shows any subset of its possible children.
const TREE: Record<string, Array<{ name: string; kind: 'file' | 'directory' }>> = {
  '': [
    { name: 'a', kind: 'directory' },
    { name: 'b', kind: 'directory' },
    { name: 'README.md', kind: 'file' },
  ],
  a: [
    { name: 'c', kind: 'directory' },
    { name: 'x.ts', kind: 'file' },
  ],
  b: [
    { name: 'y.ts', kind: 'file' },
    { name: 'z.ts', kind: 'file' },
  ],
  'a/c': [{ name: 'w.ts', kind: 'file' }],
};
const FOLDERS = Object.keys(TREE);

/** A folder's listing: the indexes of the children it shows, or null for a failed listing. */
type Listing = number[] | null;

function listingValue(folder: string, listing: Listing): FolderListing {
  if (listing === null) return { status: 'error', error: { type: 'not-found', path: folder } };
  const children = TREE[folder]!;
  return {
    status: 'ready',
    entries: Object.fromEntries(
      listing.map((index) => [
        listingEntryKey(children[index]!.name),
        { kind: children[index]!.kind },
      ])
    ),
  };
}

/** The node paths the projection must show for these listings. */
function expectedNodes(listings: Map<string, Listing>): string[] {
  const paths: string[] = [];
  const visit = (folder: string) => {
    const listing = listings.get(folder);
    if (!listing) return;
    for (const index of listing) {
      const child = TREE[folder]![index]!;
      const relative = folder ? `${folder}/${child.name}` : child.name;
      paths.push(`${WORKSPACE}/${relative}`);
      if (child.kind === 'directory') visit(relative);
    }
  };
  visit('');
  return paths.sort();
}

function setup(initial: Map<string, Listing>) {
  const cells = new Map<string, Cell<FolderListing>>();
  const cellFor = (path: string) => {
    let existing = cells.get(path);
    if (!existing) {
      existing = cell(listingValue(path, initial.get(path) ?? null));
      cells.set(path, existing);
    }
    return existing;
  };
  const provider = expose(
    filesWireContract.listing,
    { listing: async (key) => cellFor(key.path) },
    {
      mutations: { refresh: async () => ok(undefined) },
      publish: { listing: 'diff' },
    }
  );
  const wire = createTestWire(defineContract({ listing: filesWireContract.listing }), {
    listing: provider,
  });
  wireClient.current = wire.client;
  const store = new FilesStore('project-1', 'workspace-1', WORKSPACE, undefined);
  return { store, cellFor };
}

/** Lets the in-process wire deliver: bounded microtask drains, no timers or wall-clock time. */
async function settle(done: () => boolean, turns = 500): Promise<void> {
  for (let i = 0; i < turns && !done(); i += 1) await Promise.resolve();
}

const listingArb = (folder: string): fc.Arbitrary<Listing> =>
  fc.option(fc.subarray(TREE[folder]!.map((_, index) => index)), { freq: 5 });

const initialArb = fc
  .tuple(...FOLDERS.map((folder) => listingArb(folder)))
  .map(
    (listings) =>
      new Map<string, Listing>(FOLDERS.map((folder, index) => [folder, listings[index] ?? null]))
  );

const stepArb = fc
  .constantFrom(...FOLDERS)
  .chain((folder) => listingArb(folder).map((listing) => ({ folder, listing })));

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  wireClient.current = undefined;
});

describe('FilesStore properties', () => {
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

  it('an observing reaction converges on the rows of every ready folder', { timeout }, async () => {
    await fc.assert(
      fc.asyncProperty(initialArb, fc.array(stepArb, { maxLength: 8 }), async (initial, steps) => {
        const listings = new Map<string, Listing>(initial);
        const { store, cellFor } = setup(initial);
        let observed: string[] = [];
        const stop = autorun(() => {
          observed = [...store.nodes.keys()].sort();
        });
        disposers.push(stop, () => store.dispose());
        store.setExpandedPaths(FOLDERS.filter(Boolean).map((folder) => `${WORKSPACE}/${folder}`));
        await store.start();

        const converge = async (label: string) => {
          const expected = expectedNodes(listings);
          await settle(() => observed.join('\n') === expected.join('\n'));
          expect(observed, label).toEqual(expected);
        };
        await converge('initial listings');
        for (const [index, { folder, listing }] of steps.entries()) {
          listings.set(folder, listing);
          cellFor(folder).set(listingValue(folder, listing));
          await converge(`after step ${index}`);
        }
        stop();
        store.dispose();
      }),
      { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
    );
  });
});
