// Laws of the OpenFileStore buffer and git facets:
//
// 1. Edit tracking survives any acquire/release/linger history: whenever a buffer is held, an edit
//    marks the entry dirty exactly when the text differs from the last disk content, and a dirty
//    edit is persisted for crash recovery after the debounce, just as for a freshly opened file.
// 2. A git facet converges on its latest snapshot: after any sequence of snapshots it is ready
//    with exactly the latest text, or in an error state when the latest snapshot has no text. It
//    never reports ready with text from an earlier snapshot.
//
// Guards:
// - e5983933c6 (law 2) a file with no content at the diffed ref kept showing the previous text
//
// Law 1 also covers a regression caught before release: a84282ed60 (#1764, the content listener
// disposed on close was not re-attached on re-open).
import { encodeResourceUri } from '@emdash/core/primitives/path/api';
import type { ContentUnavailableCode, FileContentModel } from '@emdash/core/runtimes/files/api';
import { createManualClock, type ManualClock } from '@emdash/shared/testing';
import { stableStringify } from '@emdash/shared/util';
import { defineContract } from '@emdash/wire/rpc';
import { cell, expose, type Cell } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filesWireContract, type FilesContentKey } from '@core/features/files/api';
import { hostFileRefFromNativePath, portablePath } from '@core/primitives/desktop-runtime/api';
import { HEAD_REF } from '@core/primitives/git/api';
import type { FacetDescriptor, FacetHandle, FacetHandleBinder } from './facet-handle';
import {
  BUFFER_AUTOSAVE_DEBOUNCE_MS,
  OPEN_FILE_LINGER_MS,
  OpenFileStore,
  type OpenFileLease,
} from './open-file-store';

const wireClient = vi.hoisted(() => ({ current: undefined as unknown }));
const editorClient = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => wireClient.current,
}));

vi.mock('@core/features/editor/api/browser/client', () => ({
  getEditorClient: async () => editorClient.current,
}));

const BUFFER = { kind: 'buffer' } as const;
const DISK = { kind: 'disk' } as const;
const GIT_HEAD = { kind: 'git', ref: HEAD_REF } as const;
const FILE_PATH = '/repo/src/file.ts';

class FakeFacetHandle implements FacetHandle {
  private text: string;
  private readonly listeners = new Set<() => void>();

  constructor(descriptor: FacetDescriptor) {
    this.text = descriptor.initialText;
  }

  getText(): string {
    return this.text;
  }

  setReadOnly(): void {}

  setText(text: string): void {
    if (text === this.text) return;
    this.text = text;
    for (const listener of [...this.listeners]) listener();
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.listeners.clear();
  }
}

function textContent(content: string, etag: string): Extract<FileContentModel, { kind: 'text' }> {
  return {
    kind: 'text',
    path: portablePath('file.ts'),
    etag,
    byteSize: content.length,
    readonly: false,
    content,
    eol: 'lf',
  };
}

type Harness = {
  store: OpenFileStore;
  clock: ManualClock;
  publish(key: FilesContentKey, value: FileContentModel): void;
  saveBufferCalls: Array<{ uri: string; content: string }>;
  /** The editor domain's backup rows, keyed by ResourceUri. */
  backups: Map<string, string>;
  diskKey: FilesContentKey;
  gitKey: FilesContentKey;
};

const live: Harness[] = [];

function setup(): Harness {
  const clock = createManualClock();
  const cells = new Map<string, Cell<FileContentModel | undefined>>();
  const cellFor = (key: FilesContentKey) => {
    const id = stableStringify(key);
    let existing = cells.get(id);
    if (!existing) {
      existing = cell<FileContentModel | undefined>(undefined);
      existing.set(undefined, { status: 'loading', notify: false });
      cells.set(id, existing);
    }
    return existing;
  };
  const provider = expose(
    filesWireContract.content,
    { content: (key) => cellFor(key) },
    { lingerMs: 0 }
  );
  const wire = createTestWire(defineContract({ content: filesWireContract.content }), {
    content: provider,
  });
  wireClient.current = wire.client;

  const saveBufferCalls: Array<{ uri: string; content: string }> = [];
  const backups = new Map<string, string>();
  editorClient.current = {
    saveBuffer: async (input: { uri: string; content: string }) => {
      saveBufferCalls.push(input);
      backups.set(input.uri, input.content);
    },
    clearBuffer: async (input: { uri: string }) => {
      backups.delete(input.uri);
    },
    getBuffer: async () => null,
  };

  const binder: FacetHandleBinder = {
    createHandle: (descriptor) => new FakeFacetHandle(descriptor),
  };
  const store = new OpenFileStore({ clock });
  store.registerBinder(binder);
  const uri = encodeResourceUri(hostFileRefFromNativePath(FILE_PATH));
  const harness: Harness = {
    store,
    clock,
    publish: (key, value) => cellFor(key).set(value),
    saveBufferCalls,
    backups,
    diskKey: { uri, source: 'disk' },
    gitKey: { uri, source: { ref: HEAD_REF } },
  };
  live.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of live.splice(0)) await harness.store.dispose();
  wireClient.current = undefined;
  editorClient.current = undefined;
});

/** Lets the in-process wire deliver: bounded microtask drains, no timers or wall-clock time. */
async function settle(done: () => boolean = () => false, turns = 500): Promise<void> {
  for (let i = 0; i < turns && !done(); i += 1) await Promise.resolve();
}

// ---------------------------------------------------------------------------
// Law 1: edit tracking across acquire/release/linger
// ---------------------------------------------------------------------------

type BufferModel = { held: number; disk: string; etag: number };
type BufferReal = { h: Harness; leases: Array<[OpenFileLease, OpenFileLease]> };

const text = fc.constantFrom('', 'a', 'b', 'disk', 'edited', 'a\nb');

class Acquire implements fc.AsyncCommand<BufferModel, BufferReal> {
  check = () => true;
  async run(model: BufferModel, real: BufferReal) {
    const ref = hostFileRefFromNativePath(FILE_PATH);
    const pair: [OpenFileLease, OpenFileLease] = [
      real.h.store.acquire(ref, BUFFER),
      real.h.store.acquire(ref, DISK),
    ];
    real.leases.push(pair);
    model.held += 1;
    const entry = pair[0].entry;
    await settle(() => entry.status.kind === 'ready' && entry.handleFor(BUFFER) !== undefined);
    expect(entry.handleFor(BUFFER)).toBeDefined();
  }
  toString = () => 'Acquire';
}

class Release implements fc.AsyncCommand<BufferModel, BufferReal> {
  check = (model: Readonly<BufferModel>) => model.held > 0;
  async run(model: BufferModel, real: BufferReal) {
    const pair = real.leases.pop();
    pair?.[0].release();
    pair?.[1].release();
    model.held -= 1;
    await settle();
  }
  toString = () => 'Release';
}

class Advance implements fc.AsyncCommand<BufferModel, BufferReal> {
  constructor(readonly ms: number) {}
  check = () => true;
  async run(_model: BufferModel, real: BufferReal) {
    await real.h.clock.advanceBy(this.ms);
    await settle();
  }
  toString = () => `Advance(${this.ms})`;
}

/** A backup exists only while its buffer differs from the file on disk. */
function checkBackupLaw(model: Readonly<BufferModel>, real: BufferReal): void {
  if (model.held === 0) return;
  const entry = real.leases[real.leases.length - 1]![0].entry;
  if (real.h.backups.has(entry.uri)) {
    expect(entry.dirty, 'a backup row outlived its unsaved changes').toBe(true);
  }
}

class DiskChange implements fc.AsyncCommand<BufferModel, BufferReal> {
  constructor(readonly text: string) {}
  check = () => true;
  async run(model: BufferModel, real: BufferReal) {
    model.etag += 1;
    model.disk = this.text;
    real.h.publish(real.h.diskKey, textContent(this.text, `e${model.etag}`));
    await settle();
    checkBackupLaw(model, real);
  }
  toString = () => `DiskChange(${JSON.stringify(this.text)})`;
}

class Edit implements fc.AsyncCommand<BufferModel, BufferReal> {
  constructor(readonly text: string) {}
  check = (model: Readonly<BufferModel>) => model.held > 0;
  async run(model: BufferModel, real: BufferReal) {
    const entry = real.leases[real.leases.length - 1]![0].entry;
    const handle = entry.handleFor(BUFFER);
    expect(handle).toBeDefined();
    handle!.setText(this.text);
    const dirty = this.text !== model.disk;
    expect(entry.dirty).toBe(dirty);
    const before = real.h.saveBufferCalls.length;
    await real.h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
    await settle(() => !dirty || real.h.saveBufferCalls.length > before);
    if (dirty) {
      expect(real.h.saveBufferCalls.at(-1)).toMatchObject({ uri: entry.uri, content: this.text });
    }
    checkBackupLaw(model, real);
  }
  toString = () => `Edit(${JSON.stringify(this.text)})`;
}

// Acquire, Release and Edit are listed twice: the interesting histories re-acquire a released
// buffer and then edit it, so they are weighted over clock and disk noise.
const bufferCommands = fc.commands(
  [
    fc.constant(new Acquire()),
    fc.constant(new Acquire()),
    fc.constant(new Release()),
    fc.constant(new Release()),
    text.map((value) => new Edit(value)),
    fc
      .constantFrom(1_000, OPEN_FILE_LINGER_MS - 1, OPEN_FILE_LINGER_MS, OPEN_FILE_LINGER_MS * 2)
      .map((ms) => new Advance(ms)),
    text.map((value) => new DiskChange(value)),
    text.map((value) => new Edit(value)),
  ],
  { maxCommands: 20, size: '+1' }
);

// ---------------------------------------------------------------------------
// Law 2: git facet converges on the latest snapshot
// ---------------------------------------------------------------------------

type GitSnapshot =
  | { kind: 'text'; content: string }
  | { kind: 'unavailable'; code: ContentUnavailableCode }
  | { kind: 'binary' }
  | { kind: 'too-large' };

const gitSnapshot: fc.Arbitrary<GitSnapshot> = fc.oneof(
  { weight: 3, arbitrary: text.map((content) => ({ kind: 'text' as const, content })) },
  {
    weight: 2,
    arbitrary: fc
      .constantFrom<ContentUnavailableCode>('not-found', 'no-permissions', 'unavailable')
      .map((code) => ({ kind: 'unavailable' as const, code })),
  },
  {
    weight: 1,
    arbitrary: fc.constantFrom({ kind: 'binary' as const }, { kind: 'too-large' as const }),
  }
);

function gitModel(snapshot: GitSnapshot, seq: number): FileContentModel {
  const path = portablePath('file.ts');
  switch (snapshot.kind) {
    case 'text':
      return { ...textContent(snapshot.content, `git:${seq}`), readonly: true };
    case 'unavailable':
      return { kind: 'unavailable', path, code: snapshot.code };
    case 'binary':
      return { kind: 'binary', path, etag: `git:${seq}`, byteSize: 1, readonly: true };
    case 'too-large':
      return { kind: 'too-large', path, byteSize: 1 << 30, limit: 1 << 20 };
  }
}

describe('OpenFileStore properties', () => {
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
  const interrupt = {
    interruptAfterTimeLimit: Math.floor(timeout * 0.8),
    markInterruptAsFailure: true,
  };

  it(
    'tracks edits on a held buffer after any acquire/release/linger history',
    { timeout },
    async () => {
      await fc.assert(
        fc.asyncProperty(bufferCommands, async (commands) => {
          const h = setup();
          h.publish(h.diskKey, textContent('disk', 'e0'));
          await fc.asyncModelRun(
            () => ({ model: { held: 0, disk: 'disk', etag: 0 }, real: { h, leases: [] } }),
            commands
          );
          await h.store.dispose();
        }),
        interrupt
      );
    }
  );

  it('a git facet shows exactly the latest snapshot, never earlier text', { timeout }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(gitSnapshot, { minLength: 1, maxLength: 6 }), async (snapshots) => {
        const h = setup();
        const lease = h.store.acquire(hostFileRefFromNativePath(FILE_PATH), GIT_HEAD);
        const entry = lease.entry;
        for (const [index, snapshot] of snapshots.entries()) {
          h.publish(h.gitKey, gitModel(snapshot, index));
          const status = () => entry.gitStatus(HEAD_REF);
          if (snapshot.kind === 'text') {
            await settle(
              () =>
                status()?.kind === 'ready' &&
                entry.handleFor(GIT_HEAD)?.getText() === snapshot.content
            );
            expect(status()).toEqual({ kind: 'ready' });
            expect(entry.handleFor(GIT_HEAD)?.getText()).toBe(snapshot.content);
          } else {
            const code = snapshot.kind === 'unavailable' ? snapshot.code : snapshot.kind;
            await settle(() => {
              const current = status();
              return current?.kind === 'error' && current.code === code;
            });
            expect(status()).toEqual({ kind: 'error', code });
          }
        }
        lease.release();
        await h.store.dispose();
      }),
      interrupt
    );
  });
});
