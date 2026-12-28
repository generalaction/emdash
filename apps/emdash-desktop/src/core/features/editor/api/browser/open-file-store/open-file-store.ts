import {
  decodeResourceUri,
  encodeResourceUri,
  resourceKeyFromFileRef,
  type HostFileRef,
  type ResourceKey,
  type ResourceUri,
} from '@emdash/core/primitives/path/api';
import type { ContentSeamErrorCode, FileContentModel } from '@emdash/core/runtimes/files/api';
import { err, ok, type Result } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { systemClock, type Clock, type TimerHandle } from '@emdash/shared/scheduling';
import { toast } from '@emdash/ui/react/primitives';
import { observe, remote, snapshot, type RemoteModel, type Snapshot } from '@emdash/wire/state';
import { makeObservable, observable, runInAction } from 'mobx';
import { getEditorClient } from '@core/features/editor/api/browser/client';
import { filesWireContract } from '@core/features/files/api';
import { getFilesClient } from '@core/features/files/api/browser/client';
import {
  isTooLargeToTransfer,
  TOO_LARGE_TO_TRANSFER,
} from '@core/features/files/api/browser/too-large';
import type { GitRef } from '@core/primitives/git/api';
import { log } from '@core/primitives/logging/browser/logger';
import { isDeletedWith, type DeletedTarget } from './deleted-target';
import { facetSlotKey, type Facet, type FacetHandle, type FacetHandleBinder } from './facet-handle';

/**
 * First-load deadline (spec §4): a load attempt that produced no content state
 * within this window classifies as `error(unavailable)`. Per-attempt and
 * orthogonal to the linger; the subscription stays alive while interest is
 * held, so late content still auto-recovers the entry.
 */
export const FIRST_LOAD_DEADLINE_MS = 10_000;

/**
 * The single content linger (spec §9): started on the last interest release
 * of a facet; on expiry the facet handle and its wire subscription are
 * released together. One named constant for local and remote hosts and every
 * facet kind. The store's wire bindings use `lingerMs: 0` so the generic
 * wire-layer linger never stacks on top of this one.
 */
export const OPEN_FILE_LINGER_MS = 15_000;

/** Debounce for crash-recovery autosave of dirty buffer text (spec §7). */
export const BUFFER_AUTOSAVE_DEBOUNCE_MS = 2_000;

/** How soon a backup lookup that failed (the store was locked) is tried again. */
export const BACKUP_LOOKUP_RETRY_MS = 2_000;

/** Larger unsaved buffers get no crash-recovery copy (about 2 MB as UTF-16). */
export const MAX_BUFFER_BACKUP_CHARS = 1_000_000;

/** The closed seam-error enum rendered by retryable placeholders (spec §4). */
export type SeamErrorCode = ContentSeamErrorCode;

export type ContentStatus =
  | { kind: 'loading' }
  | { kind: 'ready' }
  | { kind: 'orphaned' }
  | { kind: 'error'; code: SeamErrorCode };

export type SaveFileError =
  | { type: 'not-open' }
  | { type: 'readonly' }
  | { type: 'no-etag' }
  | { type: 'conflict' }
  | { type: 'write-failed'; message: string }
  /** The write would not fit one Wire frame (remote hosts only); nothing was sent. */
  | { type: 'too-large'; message: string };

/**
 * The observable per-file view consumers get from the store: content status,
 * editing flags on the buffer facet, and facet handles. Tabs and panes own
 * "what is open where"; they consume this and never carry content state.
 */
export interface OpenFileEntry {
  readonly key: ResourceKey;
  /** Current serialized identity (first-seen spelling; updated on re-key). */
  readonly uri: ResourceUri;
  /** File content status, driven by the disk source when one is bound. */
  readonly status: ContentStatus;
  readonly dirty: boolean;
  readonly conflicted: boolean;
  readonly saving: boolean;
  readonly readOnly: boolean;
  handleFor(facet: Facet): FacetHandle | undefined;
  /** Per-ref readiness of a git snapshot facet (spec §6). */
  gitStatus(ref: GitRef): ContentStatus | undefined;
}

export type OpenFileLease = {
  readonly entry: OpenFileEntry;
  release(): void;
};

const LOADING: ContentStatus = { kind: 'loading' };
const READY: ContentStatus = { kind: 'ready' };
const ORPHANED: ContentStatus = { kind: 'orphaned' };

type ContentRemote = RemoteModel<typeof filesWireContract.content>;
type ContentMember = ReturnType<ContentRemote>;

type SourceBinding = {
  scope: Scope;
  member: ContentMember | null;
  deadline: TimerHandle | null;
};

type GitSourceBinding = SourceBinding & {
  ref: GitRef;
  lastText: string | undefined;
};

type FacetSlot = {
  readonly facet: Facet;
  interest: number;
  handle: FacetHandle | null;
  pendingHandle: boolean;
  /** Bumped whenever the slot's handle is reset; stales in-flight creations. */
  epoch: number;
  unsubscribeChange: (() => void) | null;
  lingerTimer: TimerHandle | null;
};

const BUFFER_SLOT = 'buffer';
const DISK_SLOT = 'disk';

class OpenFileEntryImpl implements OpenFileEntry {
  key: ResourceKey;
  uri: ResourceUri;
  status: ContentStatus = LOADING;
  dirty = false;
  conflicted = false;
  saving = false;
  readOnly = false;

  readonly facetHandles = observable.map<string, FacetHandle>([], { deep: false });
  readonly gitStatuses = observable.map<string, ContentStatus>([], { deep: false });

  readonly slots = new Map<string, FacetSlot>();
  diskSource: SourceBinding | null = null;
  readonly gitSources = new Map<string, GitSourceBinding>();

  /** Last disk text and its etag, or '' for a successful write with no text snapshot. */
  lastDiskText: string | undefined;
  lastDiskEtag: string | undefined;
  /** Etag of the buffer's base, or '' when a saved version was never observed. */
  baseEtag: string | undefined;
  /** True once the disk content has been readable — gates orphan vs not-found. */
  everReady = false;
  /** Buffer text carried across a re-key, applied once the new handle exists. */
  pendingBufferSeed: string | undefined;
  /** The disk version that carried text started from, so a changed file still conflicts. */
  pendingBufferBaseEtag: string | undefined;
  /** Bumped on every user edit, save and discard; a late backup lookup checks it. */
  changeSeq = 0;
  /** Bumped when the file is deleted in Emdash; a save or backup write in flight checks it. */
  discardSeq = 0;
  /** A failed backup lookup's retry; `backupLookupSeq` is `changeSeq` when it first ran. */
  backupLookupSeq = 0;
  backupLookupRetry: TimerHandle | null = null;
  backupLookupInFlight = false;
  /** Suppresses buffer change handling while the store itself writes text. */
  applyingStoreEdit = false;
  autosaveTimer: TimerHandle | null = null;
  /** Settles, never rejecting, when the write in flight has finished. */
  pendingWrite: Promise<void> | null = null;

  constructor(key: ResourceKey, uri: ResourceUri) {
    this.key = key;
    this.uri = uri;
    makeObservable(this, {
      key: observable.ref,
      uri: observable.ref,
      status: observable.ref,
      dirty: observable,
      conflicted: observable,
      saving: observable,
      readOnly: observable,
    });
  }

  handleFor(facet: Facet): FacetHandle | undefined {
    return this.facetHandles.get(facetSlotKey(facet));
  }

  gitStatus(ref: GitRef): ContentStatus | undefined {
    return this.gitStatuses.get(facetSlotKey({ kind: 'git', ref }));
  }
}

export interface FileSaveEvent {
  readonly ref: HostFileRef;
  readonly text: string;
}

type SaveListener = (event: FileSaveEvent) => void | Promise<void>;

/**
 * The app-global owner of open-file state (spec §4/§7/§9): one instance per
 * app, keyed by ResourceKey, editor-framework-free. Consumers acquire
 * ref-counted interest in a file's facets and observe one entry; all editing
 * policy — dirty tracking, etag preconditions, conflict handling,
 * reload-from-disk, crash-recovery autosave, lifetimes — lives here. Content
 * arrives exclusively through the files domain client; facet handles arrive
 * through the registered {@link FacetHandleBinder}.
 */
export class OpenFileStore {
  private readonly saveListeners = new Set<SaveListener>();
  private flushing: Promise<number> | null = null;
  private flushAgain = false;

  onDidSave(listener: SaveListener): () => void {
    this.saveListeners.add(listener);
    return () => {
      this.saveListeners.delete(listener);
    };
  }

  private readonly entries = new Map<ResourceKey, OpenFileEntryImpl>();
  private readonly scope = createScope({ label: 'open-file-store' });
  private readonly clock: Clock;
  private binder: FacetHandleBinder | null = null;
  private binderWaiters: Array<(binder: FacetHandleBinder) => void> = [];
  private contentRemotePromise: Promise<ContentRemote> | null = null;

  constructor(options: { clock?: Clock } = {}) {
    this.clock = options.clock ?? systemClock;
  }

  /**
   * Registers the facet-handle implementation (the Monaco binder in
   * production, fakes in tests). Handle creation for already-loaded content
   * is deferred until a binder exists.
   */
  registerBinder(binder: FacetHandleBinder): void {
    this.binder = binder;
    const waiters = this.binderWaiters;
    this.binderWaiters = [];
    for (const resolve of waiters) resolve(binder);
  }

  /**
   * Acquires ref-counted interest in one facet of `ref`'s entry. Spellings
   * that normalize to the same ResourceKey share one entry and one in-flight
   * load. Re-acquiring an errored facet restarts the load attempt — failed
   * loads are never cached.
   */
  acquire(ref: HostFileRef, facet: Facet): OpenFileLease {
    const key = resourceKeyFromFileRef(ref);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = new OpenFileEntryImpl(key, encodeResourceUri(ref));
      this.entries.set(key, entry);
    }

    const slotKey = facetSlotKey(facet);
    let slot = entry.slots.get(slotKey);
    if (!slot) {
      slot = {
        facet,
        interest: 0,
        handle: null,
        pendingHandle: false,
        epoch: 0,
        unsubscribeChange: null,
        lingerTimer: null,
      };
      entry.slots.set(slotKey, slot);
    }
    slot.interest += 1;
    slot.lingerTimer?.dispose();
    slot.lingerTimer = null;

    if (facet.kind === 'git') {
      this.ensureGitSource(entry, slotKey, facet.ref);
      const gitStatus = entry.gitStatuses.get(slotKey);
      const binding = entry.gitSources.get(slotKey);
      if (gitStatus?.kind === 'error' && binding) this.restartGitLoad(entry, slotKey, binding);
    } else {
      this.ensureDiskSource(entry);
      if (entry.status.kind === 'error' && entry.diskSource) {
        this.restartDiskLoad(entry, entry.diskSource);
      }
      this.ensureDiskFacetHandles(entry);
    }

    let released = false;
    return {
      entry,
      release: () => {
        if (released) return;
        released = true;
        this.releaseFacet(entry, slotKey);
      },
    };
  }

  /** The entry for `ref`, if any facet of it is currently retained. */
  peek(ref: HostFileRef): OpenFileEntry | undefined {
    return this.entries.get(resourceKeyFromFileRef(ref));
  }

  /** All entries whose buffer currently has unsaved changes. */
  dirtyEntries(): OpenFileEntry[] {
    return [...this.entries.values()].filter((entry) => entry.dirty);
  }

  /** Saves every dirty buffer; false when any save failed (e.g. a conflict). */
  async saveAllDirty(): Promise<boolean> {
    let allSaved = true;
    for (const entry of this.dirtyEntries()) {
      const result = await this.save(entry);
      if (!result.success) allSaved = false;
    }
    return allSaved;
  }

  /** Discards every dirty buffer by reloading it from disk. */
  discardAllDirty(): void {
    for (const entry of this.dirtyEntries()) this.reloadFromDisk(entry);
  }

  /** Discards unsaved buffers for files under `root`, such as a deleted task's workspace. */
  discardUnder(root: HostFileRef): void {
    const prefix = `${encodeResourceUri(root)}/`;
    for (const entry of this.dirtyEntries()) {
      if (entry.uri.startsWith(prefix)) this.reloadFromDisk(entry);
    }
  }

  /**
   * Discards everything unsaved for a file or folder the user deleted in Emdash: edits, conflicts,
   * text carried across a rename and crash-recovery backups. Unlike {@link reloadFromDisk} it does
   * not need the buffer or the disk text to be loaded. A file deleted outside Emdash keeps its
   * edits and never comes through here.
   */
  discardDeleted(target: DeletedTarget): void {
    for (const entry of [...this.entries.values()]) {
      const decoded = decodeResourceUri(entry.uri);
      if (decoded.success && isDeletedWith(target, decoded.data)) this.discardEntry(entry);
    }
    // A backup from an earlier run may exist without the file being open.
    this.clearBackup(encodeResourceUri(target.ref));
  }

  private discardEntry(entry: OpenFileEntryImpl): void {
    entry.changeSeq += 1;
    entry.discardSeq += 1;
    entry.pendingBufferSeed = undefined;
    entry.pendingBufferBaseEtag = undefined;
    entry.backupLookupRetry?.dispose();
    entry.backupLookupRetry = null;
    const handle = entry.slots.get(BUFFER_SLOT)?.handle;
    if (handle && entry.lastDiskText !== undefined) {
      this.silentSet(entry, handle, entry.lastDiskText);
      entry.baseEtag = entry.lastDiskEtag;
    }
    runInAction(() => {
      // A write in flight no longer decides what the buffer is compared with.
      entry.saving = false;
    });
    this.setDirty(entry, false, { force: true });
    for (const slotKey of [BUFFER_SLOT, DISK_SLOT]) {
      if (entry.slots.get(slotKey)?.interest === 0) this.teardownSlot(entry, slotKey);
    }
  }

  /**
   * Writes the buffer through the content model's etag-preconditioned write
   * mutation. A stale etag classifies as a conflict: the entry flags
   * `conflicted` and the caller resolves via `{ overwrite: true }` or
   * {@link reloadFromDisk}. A successful save clears the crash-recovery
   * buffer.
   *
   * One write runs per file. A write sent during another would carry the etag
   * that one is replacing and report a conflict with the app's own save, so a
   * later save waits and then writes only what is still unsaved.
   */
  async save(
    entry: OpenFileEntry,
    options: { overwrite?: boolean } = {}
  ): Promise<Result<void, SaveFileError>> {
    const current = () => {
      const impl = this.entries.get(entry.key);
      return impl === entry ? impl : undefined;
    };
    let impl = current();
    let waited = false;
    while (impl?.pendingWrite) {
      await impl.pendingWrite;
      waited = true;
      impl = current();
    }
    if (!impl) return err({ type: 'not-open' as const });
    if (waited && !impl.dirty) return ok(undefined);

    const target = impl;
    const write = this.writeBuffer(target, options).finally(() => {
      target.pendingWrite = null;
    });
    target.pendingWrite = write.then(
      () => undefined,
      () => undefined
    );
    return write;
  }

  private async writeBuffer(
    impl: OpenFileEntryImpl,
    options: { overwrite?: boolean }
  ): Promise<Result<void, SaveFileError>> {
    if (impl.readOnly) return err({ type: 'readonly' as const });
    const slot = impl.slots.get(BUFFER_SLOT);
    const handle = slot?.handle;
    const binding = impl.diskSource;
    if (!handle || !binding?.member) return err({ type: 'not-open' as const });
    if (impl.conflicted && !options.overwrite) return err({ type: 'conflict' as const });

    const content = handle.getText();
    const precondition = options.overwrite
      ? ({ kind: 'overwrite' } as const)
      : impl.baseEtag
        ? ({ kind: 'etag', etag: impl.baseEtag } as const)
        : null;
    if (!precondition) return err({ type: 'no-etag' as const });

    impl.changeSeq += 1;
    const { discardSeq } = impl;
    // Deleted during the write: nothing is left to save, and the result must not mark it unsaved.
    const discarded = () => impl.discardSeq !== discardSeq;
    runInAction(() => {
      impl.saving = true;
    });
    try {
      const invocation = await binding.member.mutations
        .write({ content, precondition })
        .catch((error: unknown) => {
          if (isTooLargeToTransfer(error)) return null;
          throw error;
        });
      if (discarded()) return ok(undefined);
      if (!invocation) return err({ type: 'too-large' as const, message: TOO_LARGE_TO_TRANSFER });
      if (!invocation.result.success) {
        const failure = invocation.result.error;
        if (failure.type === 'etag-mismatch') {
          // No refresh needed: the disk watch pushes the newer content that
          // caused the mismatch (and refresh mid-flight can force a resync
          // that stalls the next mutation's cursor settlement).
          runInAction(() => {
            impl.conflicted = true;
          });
          return err({ type: 'conflict' as const });
        }
        return err({ type: 'write-failed' as const, message: JSON.stringify(failure) });
      }
      await invocation.settled;
      if (discarded()) return ok(undefined);

      const latest = binding.member ? snapshot(binding.member.states.content).value : undefined;
      if (latest?.kind === 'text') {
        // The post-write read can already see a replacement. Follow it only if
        // the user hasn't continued editing the submitted text.
        impl.lastDiskText = latest.content;
        impl.lastDiskEtag = latest.etag;
        if (handle.getText() === content) this.silentSet(impl, handle, latest.content);
        const conflict = latest.content !== content && handle.getText() !== latest.content;
        // Neither the old nor the incoming etag identifies the submitted version.
        // An empty base survives recovery (even if disk returned to its original
        // bytes) and cannot be used as an etag write precondition.
        impl.baseEtag = conflict ? '' : latest.etag;
        runInAction(() => {
          impl.conflicted = conflict;
        });
      } else {
        // The file may already be gone. Compare further edits with what we saved,
        // but never authorize another write with the pre-save etag.
        impl.lastDiskText = content;
        impl.lastDiskEtag = '';
        impl.baseEtag = '';
      }
      this.reconcileDirty(impl);
      // A flush during the write may already have backed up edits with the old base.
      if (impl.dirty && !impl.autosaveTimer) this.scheduleBackup(impl);
      this.maybeScheduleBufferEviction(impl);
      const decoded = decodeResourceUri(impl.uri);
      if (decoded.success) {
        const event = Object.freeze({ ref: decoded.data, text: content });
        for (const listener of [...this.saveListeners]) {
          try {
            void Promise.resolve(listener(event)).catch((error) =>
              log.warn('File save listener failed', error)
            );
          } catch (error) {
            log.warn('File save listener failed', error);
          }
        }
      }
      return ok(undefined);
    } finally {
      runInAction(() => {
        impl.saving = false;
      });
    }
  }

  /**
   * Discards buffer edits by reloading the last-known disk content into the
   * buffer (the "reload / discard" conflict resolution). Clears the dirty and
   * conflicted flags and the crash-recovery buffer.
   */
  reloadFromDisk(entry: OpenFileEntry): void {
    const impl = this.entries.get(entry.key);
    if (!impl || impl !== entry) return;
    const handle = impl.slots.get(BUFFER_SLOT)?.handle;
    if (!handle || impl.lastDiskText === undefined) return;
    impl.changeSeq += 1;
    this.silentSet(impl, handle, impl.lastDiskText);
    impl.baseEtag = impl.lastDiskEtag;
    runInAction(() => {
      impl.conflicted = false;
    });
    this.setDirty(impl, false, { force: true });
    this.maybeScheduleBufferEviction(impl);
  }

  /**
   * Re-keys an entry after a rename/move (spec §4: refs do not survive
   * renames implicitly — the owner re-keys). Buffer text and dirty state are
   * preserved; the crash-recovery row moves to the new ResourceUri; facet
   * handles and wire subscriptions restart under the new identity.
   *
   * A path holds one buffer and one backup. When both files have unsaved text
   * the entry therefore stays at its old path, backed up there at once, and
   * this resolves to 'kept-old-path': its tabs must not be retargeted.
   */
  async rekey(from: HostFileRef, to: HostFileRef): Promise<'kept-old-path' | undefined> {
    const oldKey = resourceKeyFromFileRef(from);
    const entry = this.entries.get(oldKey);
    if (!entry) return;
    const newKey = resourceKeyFromFileRef(to);
    const newUri = encodeResourceUri(to);
    if (newKey === oldKey && newUri === entry.uri) return;

    const oldUri = entry.uri;
    const bufferSlot = entry.slots.get(BUFFER_SLOT);
    // A buffer renamed again before it reloaded still holds its text in the carried seed.
    const unsavedText = () =>
      entry.dirty ? (bufferSlot?.handle?.getText() ?? entry.pendingBufferSeed) : undefined;
    const backedUpText = unsavedText();
    const targetIsUnsaved = () => newKey !== oldKey && this.entries.get(newKey)?.dirty === true;
    if (backedUpText !== undefined && targetIsUnsaved()) {
      await this.writeBackupNow(entry);
      return 'kept-old-path';
    }

    // A rename always completes in the editor; a backup the store refuses stays pending.
    let backupRefused = false;
    if (backedUpText !== undefined) {
      const client = await getEditorClient();
      // The moved text stays recoverable as the new path's backup, even when that path is open
      // (restored on its next open). An open file there with unsaved edits keeps its own backup.
      if (!targetIsUnsaved()) {
        const base = entry.baseEtag ?? entry.pendingBufferBaseEtag;
        backupRefused = !(await writeBackupRow(client, newUri, backedUpText, base).then(
          () => true,
          () => false
        ));
      }
      await client.clearBuffer({ uri: oldUri }).catch(() => undefined);
    }
    if (this.entries.get(oldKey) !== entry) return;

    // The buffer stays editable during the awaits above, so carry its text as it is now.
    const dirtyText = unsavedText();
    const movedBase = entry.baseEtag ?? entry.pendingBufferBaseEtag;
    const editedMeanwhile = dirtyText !== backedUpText;
    if (dirtyText !== undefined && targetIsUnsaved()) {
      // The open file was edited during the awaits above, which cleared this entry's backup.
      await this.writeBackupNow(entry);
      return 'kept-old-path';
    }

    this.entries.delete(oldKey);
    if (newKey !== oldKey && this.entries.has(newKey)) {
      // The target identity is already open; the moved entry cannot merge into
      // it, so its facets tear down and holders re-acquire under the new key.
      for (const slotKey of [...entry.slots.keys()]) this.teardownSlot(entry, slotKey);
      // A known limit: with the store locked, the moved text has nowhere to stay.
      if (backupRefused) log.warn('Backup store locked; text renamed onto an open file is lost');
      else if (editedMeanwhile && !this.entries.get(newKey)?.dirty) {
        void replaceBackupRow(newUri, dirtyText, movedBase);
      }
      return;
    }
    this.entries.set(newKey, entry);
    runInAction(() => {
      entry.key = newKey;
      entry.uri = newUri;
      entry.dirty = dirtyText !== undefined;
      entry.conflicted = false;
      entry.status = LOADING;
    });

    entry.pendingBufferSeed = dirtyText;
    entry.pendingBufferBaseEtag = dirtyText === undefined ? undefined : movedBase;
    entry.autosaveTimer?.dispose();
    entry.autosaveTimer = null;
    if (dirtyText !== undefined && (backupRefused || editedMeanwhile)) this.scheduleBackup(entry);
    else if (editedMeanwhile) void replaceBackupRow(newUri, undefined, undefined);
    entry.lastDiskText = undefined;
    entry.lastDiskEtag = undefined;
    entry.baseEtag = undefined;
    entry.everReady = false;

    for (const slot of entry.slots.values()) this.resetSlotHandle(entry, slot);
    runInAction(() => {
      entry.facetHandles.clear();
    });

    if (entry.diskSource) {
      const binding = entry.diskSource;
      entry.diskSource = null;
      binding.deadline?.dispose();
      void binding.scope.dispose();
    }
    for (const binding of entry.gitSources.values()) {
      binding.deadline?.dispose();
      void binding.scope.dispose();
    }
    entry.gitSources.clear();
    runInAction(() => {
      entry.gitStatuses.clear();
    });

    for (const [slotKey, slot] of entry.slots) {
      if (slot.facet.kind === 'git') this.ensureGitSource(entry, slotKey, slot.facet.ref);
    }
    if (entry.slots.has(BUFFER_SLOT) || entry.slots.has(DISK_SLOT)) {
      this.ensureDiskSource(entry);
    }
  }

  async dispose(): Promise<void> {
    for (const entry of [...this.entries.values()]) {
      for (const slotKey of [...entry.slots.keys()]) this.teardownSlot(entry, slotKey);
    }
    this.entries.clear();
    this.contentRemotePromise = null;
    await this.scope.dispose();
  }

  // ---------------------------------------------------------------------------
  // Wire sources
  // ---------------------------------------------------------------------------

  private bindContentRemote(): Promise<ContentRemote> {
    // lingerMs 0: the store owns the single content linger (spec §9); the
    // generic wire-layer linger must not stack a second window on top.
    this.contentRemotePromise ??= getFilesClient().then((client) =>
      remote(filesWireContract.content, client.content, { scope: this.scope, lingerMs: 0 })
    );
    return this.contentRemotePromise;
  }

  private ensureDiskSource(entry: OpenFileEntryImpl): void {
    if (entry.diskSource) return;
    const scope = this.scope.child(`content:disk:${entry.uri}`);
    const binding: SourceBinding = { scope, member: null, deadline: null };
    entry.diskSource = binding;
    scope.add(() => {
      binding.deadline?.dispose();
    });
    this.setStatus(entry, LOADING);
    this.armDeadline(binding, () => {
      if (entry.diskSource !== binding || entry.status.kind !== 'loading') return;
      this.transitionError(entry, 'unavailable');
    });
    const uri = entry.uri;
    void this.bindContentRemote()
      .then((contentRemote) => {
        if (scope.disposed || entry.diskSource !== binding) return;
        // Retain before dereferencing: with lingerMs 0 an unretained family
        // member is disposed at birth. The retention is released with the
        // binding scope, so handle and subscription go together (spec §9).
        const key = { uri, source: 'disk' as const };
        scope.add(contentRemote.retain(key));
        const member = contentRemote(key);
        binding.member = member;
        observe(member.states.content, (snap) => this.onDiskSnapshot(entry, binding, snap), {
          scope,
          immediate: true,
        });
      })
      .catch(() => {
        if (entry.diskSource === binding) this.transitionError(entry, 'unavailable');
      });
  }

  private onDiskSnapshot(
    entry: OpenFileEntryImpl,
    binding: SourceBinding,
    snap: Snapshot<FileContentModel | undefined>
  ): void {
    if (entry.diskSource !== binding) return;
    if (snap.status === 'error') {
      binding.deadline?.dispose();
      binding.deadline = null;
      this.transitionError(entry, 'unavailable');
      return;
    }
    const value = snap.value;
    if (!value) return;
    binding.deadline?.dispose();
    binding.deadline = null;
    this.applyDiskContent(entry, value);
  }

  /** Restarts a load attempt on an existing binding (re-acquire after error). */
  private restartDiskLoad(entry: OpenFileEntryImpl, binding: SourceBinding): void {
    this.setStatus(entry, LOADING);
    this.armDeadline(binding, () => {
      if (entry.diskSource !== binding || entry.status.kind !== 'loading') return;
      this.transitionError(entry, 'unavailable');
    });
    const member = binding.member;
    if (!member) return;
    void member.states.content
      .refresh()
      .then(() => {
        if (entry.diskSource !== binding) return;
        const value = snapshot(member.states.content).value;
        if (!value) return;
        binding.deadline?.dispose();
        binding.deadline = null;
        this.applyDiskContent(entry, value);
      })
      .catch(() => {
        if (entry.diskSource !== binding || entry.status.kind !== 'loading') return;
        binding.deadline?.dispose();
        binding.deadline = null;
        this.transitionError(entry, 'unavailable');
      });
  }

  private ensureGitSource(entry: OpenFileEntryImpl, slotKey: string, ref: GitRef): void {
    if (entry.gitSources.has(slotKey)) return;
    const scope = this.scope.child(`content:${slotKey}:${entry.uri}`);
    const binding: GitSourceBinding = {
      scope,
      member: null,
      deadline: null,
      ref,
      lastText: undefined,
    };
    entry.gitSources.set(slotKey, binding);
    scope.add(() => {
      binding.deadline?.dispose();
    });
    this.setGitStatus(entry, slotKey, LOADING);
    this.armDeadline(binding, () => {
      if (entry.gitSources.get(slotKey) !== binding) return;
      if (entry.gitStatuses.get(slotKey)?.kind !== 'loading') return;
      this.setGitStatus(entry, slotKey, { kind: 'error', code: 'unavailable' });
    });
    const uri = entry.uri;
    void this.bindContentRemote()
      .then((contentRemote) => {
        if (scope.disposed || entry.gitSources.get(slotKey) !== binding) return;
        const key = { uri, source: { ref } };
        scope.add(contentRemote.retain(key));
        const member = contentRemote(key);
        binding.member = member;
        observe(
          member.states.content,
          (snap) => this.onGitSnapshot(entry, slotKey, binding, snap),
          { scope, immediate: true }
        );
      })
      .catch(() => {
        if (entry.gitSources.get(slotKey) !== binding) return;
        this.setGitStatus(entry, slotKey, { kind: 'error', code: 'unavailable' });
      });
  }

  private onGitSnapshot(
    entry: OpenFileEntryImpl,
    slotKey: string,
    binding: GitSourceBinding,
    snap: Snapshot<FileContentModel | undefined>
  ): void {
    if (entry.gitSources.get(slotKey) !== binding) return;
    if (snap.status === 'error') {
      binding.deadline?.dispose();
      binding.deadline = null;
      this.setGitStatus(entry, slotKey, { kind: 'error', code: 'unavailable' });
      return;
    }
    const value = snap.value;
    if (!value) return;
    binding.deadline?.dispose();
    binding.deadline = null;
    switch (value.kind) {
      case 'text': {
        binding.lastText = value.content;
        this.setGitStatus(entry, slotKey, READY);
        const slot = entry.slots.get(slotKey);
        if (slot?.handle) {
          if (slot.handle.getText() !== value.content) slot.handle.setText(value.content);
        } else {
          this.createFacetHandle(entry, slotKey);
        }
        return;
      }
      case 'binary':
        this.setGitStatus(entry, slotKey, { kind: 'error', code: 'binary' });
        return;
      case 'too-large':
        this.setGitStatus(entry, slotKey, { kind: 'error', code: 'too-large' });
        return;
      case 'unavailable':
        this.setGitStatus(entry, slotKey, { kind: 'error', code: value.code });
        return;
    }
  }

  private restartGitLoad(
    entry: OpenFileEntryImpl,
    slotKey: string,
    binding: GitSourceBinding
  ): void {
    this.setGitStatus(entry, slotKey, LOADING);
    this.armDeadline(binding, () => {
      if (entry.gitSources.get(slotKey) !== binding) return;
      if (entry.gitStatuses.get(slotKey)?.kind !== 'loading') return;
      this.setGitStatus(entry, slotKey, { kind: 'error', code: 'unavailable' });
    });
    const member = binding.member;
    if (!member) return;
    void member.states.content
      .refresh()
      .then(() => {
        if (entry.gitSources.get(slotKey) !== binding) return;
        const current = snapshot(member.states.content);
        if (current.value) this.onGitSnapshot(entry, slotKey, binding, current);
      })
      .catch(() => {
        if (entry.gitSources.get(slotKey) !== binding) return;
        if (entry.gitStatuses.get(slotKey)?.kind !== 'loading') return;
        this.setGitStatus(entry, slotKey, { kind: 'error', code: 'unavailable' });
      });
  }

  private armDeadline(binding: SourceBinding, onExpire: () => void): void {
    binding.deadline?.dispose();
    binding.deadline = this.clock.schedule(FIRST_LOAD_DEADLINE_MS, () => {
      binding.deadline = null;
      onExpire();
    });
  }

  // ---------------------------------------------------------------------------
  // Content application and editing policy
  // ---------------------------------------------------------------------------

  private applyDiskContent(entry: OpenFileEntryImpl, content: FileContentModel): void {
    switch (content.kind) {
      case 'text': {
        // A restored copy of the submitted text supplies the missing base even
        // when the buffer already has more edits.
        if (entry.lastDiskEtag === '' && entry.lastDiskText === content.content) {
          entry.baseEtag = content.etag;
          runInAction(() => {
            entry.conflicted = false;
          });
          if (entry.dirty && !entry.autosaveTimer) this.scheduleBackup(entry);
        }
        entry.lastDiskText = content.content;
        entry.lastDiskEtag = content.etag;
        entry.everReady = true;
        entry.readOnly = content.readonly;
        entry.handleFor({ kind: 'buffer' })?.setReadOnly(content.readonly);
        this.setStatus(entry, READY);
        this.ensureDiskFacetHandles(entry);
        this.applyDiskText(entry);
        return;
      }
      case 'binary':
        entry.readOnly = content.readonly;
        this.transitionError(entry, 'binary');
        return;
      case 'too-large':
        this.transitionError(entry, 'too-large');
        return;
      case 'unavailable': {
        const code = content.code;
        if (code === 'not-found' && entry.everReady) {
          // Delete events are stat-re-validated by the runtime before the
          // content state reports not-found, so this is a real deletion.
          this.setStatus(entry, ORPHANED);
        } else {
          this.transitionError(entry, code);
        }
        return;
      }
    }
  }

  private transitionError(entry: OpenFileEntryImpl, code: SeamErrorCode): void {
    runInAction(() => {
      entry.status = { kind: 'error', code };
      if (entry.dirty) entry.conflicted = true;
    });
  }

  private setStatus(entry: OpenFileEntryImpl, status: ContentStatus): void {
    runInAction(() => {
      entry.status = status;
    });
  }

  private setGitStatus(entry: OpenFileEntryImpl, slotKey: string, status: ContentStatus): void {
    runInAction(() => {
      entry.gitStatuses.set(slotKey, status);
    });
    this.recomputeGitDerivedStatus(entry);
  }

  /** Entries holding only git facets derive their status from those facets. */
  private recomputeGitDerivedStatus(entry: OpenFileEntryImpl): void {
    if (entry.diskSource) return;
    const statuses = [...entry.gitStatuses.values()];
    if (statuses.length === 0) return;
    const errored = statuses.find((status) => status.kind === 'error');
    const next =
      errored ?? (statuses.some((status) => status.kind === 'loading') ? LOADING : READY);
    this.setStatus(entry, next);
  }

  /** Creates any missing buffer/disk handles once disk content is available. */
  private ensureDiskFacetHandles(entry: OpenFileEntryImpl): void {
    if (entry.lastDiskText === undefined) return;
    this.createFacetHandle(entry, DISK_SLOT);
    this.createFacetHandle(entry, BUFFER_SLOT);
  }

  /**
   * Applies the current disk text to the handles: the mirror always follows;
   * the buffer follows when clean (or already matching) and flags a conflict
   * when dirty against a changed base etag.
   */
  private applyDiskText(entry: OpenFileEntryImpl): void {
    const text = entry.lastDiskText;
    if (text === undefined) return;
    const diskHandle = entry.slots.get(DISK_SLOT)?.handle;
    if (diskHandle && diskHandle.getText() !== text) diskHandle.setText(text);

    const bufferHandle = entry.slots.get(BUFFER_SLOT)?.handle;
    if (!bufferHandle) return;
    const matches = bufferHandle.getText() === text;
    if (entry.saving && !matches) {
      this.reconcileDirty(entry);
      return;
    }
    if (!entry.dirty || matches) {
      if (!matches) this.silentSet(entry, bufferHandle, text);
      entry.baseEtag = entry.lastDiskEtag;
      runInAction(() => {
        entry.conflicted = false;
      });
      this.setDirty(entry, false);
      this.maybeScheduleBufferEviction(entry);
    } else if (entry.baseEtag !== entry.lastDiskEtag) {
      runInAction(() => {
        entry.conflicted = true;
      });
    } else if (entry.baseEtag) {
      // The version these edits started from is on disk again, for example after a failed read.
      runInAction(() => {
        entry.conflicted = false;
      });
    }
  }

  private createFacetHandle(entry: OpenFileEntryImpl, slotKey: string): void {
    const slot = entry.slots.get(slotKey);
    if (!slot || slot.handle || slot.pendingHandle) return;
    const initialText =
      slot.facet.kind === 'git' ? entry.gitSources.get(slotKey)?.lastText : entry.lastDiskText;
    if (initialText === undefined) return;

    slot.pendingHandle = true;
    const epoch = slot.epoch;
    const descriptor = {
      uri: entry.uri,
      facet: slot.facet,
      initialText,
      readonly: slot.facet.kind !== 'buffer' || entry.readOnly,
    };
    void this.withBinder()
      .then((binder) => binder.createHandle(descriptor))
      .then((handle) => {
        if (entry.slots.get(slotKey) !== slot || slot.epoch !== epoch) {
          handle.dispose();
          return;
        }
        slot.pendingHandle = false;
        slot.handle = handle;
        handle.setReadOnly(slot.facet.kind !== 'buffer' || entry.readOnly);
        runInAction(() => {
          entry.facetHandles.set(slotKey, handle);
        });
        if (slot.facet.kind === 'buffer') {
          slot.unsubscribeChange = handle.onDidChange(() => this.onBufferChanged(entry));
          entry.baseEtag = entry.lastDiskEtag;
          const seed = entry.pendingBufferSeed;
          if (seed !== undefined) {
            entry.pendingBufferSeed = undefined;
            entry.baseEtag = entry.pendingBufferBaseEtag ?? entry.lastDiskEtag;
            entry.pendingBufferBaseEtag = undefined;
            this.silentSet(entry, handle, seed);
            this.reconcileDirty(entry);
          }
          this.applyDiskText(entry);
          void this.restoreBackup(entry, handle);
        } else if (slot.facet.kind === 'disk') {
          const text = entry.lastDiskText;
          if (text !== undefined && handle.getText() !== text) handle.setText(text);
        } else {
          const text = entry.gitSources.get(slotKey)?.lastText;
          if (text !== undefined && handle.getText() !== text) handle.setText(text);
        }
      })
      .catch(() => {
        if (entry.slots.get(slotKey) !== slot || slot.epoch !== epoch) return;
        slot.pendingHandle = false;
        // A binder failure degrades to an error placeholder instead of
        // wedging the entry (spec §7).
        if (slot.facet.kind === 'git') {
          this.setGitStatus(entry, slotKey, { kind: 'error', code: 'unavailable' });
        } else {
          this.transitionError(entry, 'unavailable');
        }
      });
  }

  private withBinder(): Promise<FacetHandleBinder> {
    if (this.binder) return Promise.resolve(this.binder);
    return new Promise((resolve) => {
      this.binderWaiters.push(resolve);
    });
  }

  private onBufferChanged(entry: OpenFileEntryImpl): void {
    if (entry.applyingStoreEdit) return;
    entry.changeSeq += 1;
    this.reconcileDirty(entry);
    // A clean buffer has nothing to back up (its clean transition already cleared the row).
    if (entry.dirty) this.scheduleBackup(entry);
  }

  private scheduleBackup(entry: OpenFileEntryImpl): void {
    entry.autosaveTimer?.dispose();
    entry.autosaveTimer = this.clock.schedule(BUFFER_AUTOSAVE_DEBOUNCE_MS, () => {
      entry.autosaveTimer = null;
      void this.writeBackup(entry);
    });
  }

  /**
   * On focus loss and session end: retries failed lookups and refused clears, then writes
   * pending backups one at a time, stopping at the first refusal. One flush runs at a time: a
   * call during a flush returns it and asks for one more pass, skipped if the store refused,
   * so a locked store costs one wait however many callers there are.
   */
  flushPendingBackups(): Promise<number> {
    if (this.flushing) {
      this.flushAgain = true;
      return this.flushing;
    }
    const flush = this.flushOnce().then(({ written, refused }) => {
      this.flushing = null;
      const again = this.flushAgain && !refused;
      this.flushAgain = false;
      if (again) void this.flushPendingBackups();
      return written;
    });
    this.flushing = flush;
    return flush;
  }

  /** Refused clears first (one attempt), then pending backups one at a time. */
  private async flushOnce(): Promise<{ written: number; refused: boolean }> {
    for (const entry of this.entries.values()) this.retryBackupLookup(entry);
    let written = 0;
    try {
      if (!(await (await getEditorClient()).retryFailedClears())) return { written, refused: true };
      for (const entry of [...this.entries.values()].filter((e) => e.autosaveTimer)) {
        if (!(await this.writeBackupNow(entry))) return { written, refused: true };
        written += 1;
      }
      return { written, refused: false };
    } catch {
      return { written, refused: true };
    }
  }

  /** Writes the backup without waiting for its delay; one the store refuses stays pending. */
  private writeBackupNow(entry: OpenFileEntryImpl): Promise<boolean> {
    entry.autosaveTimer?.dispose();
    entry.autosaveTimer = null;
    return this.writeBackup(entry);
  }

  private async writeBackup(entry: OpenFileEntryImpl): Promise<boolean> {
    // Before its buffer exists (just renamed), the entry's text is the carried seed.
    const text = entry.slots.get(BUFFER_SLOT)?.handle?.getText() ?? entry.pendingBufferSeed;
    if (text === undefined || !entry.dirty) return true;
    const { uri, discardSeq } = entry;
    try {
      const client = await getEditorClient();
      if (entry.discardSeq !== discardSeq) return true;
      await writeBackupRow(client, uri, text, entry.baseEtag ?? entry.pendingBufferBaseEtag);
      // Deleted during the write, which may have landed after the discard cleared the backup.
      if (entry.discardSeq !== discardSeq) this.dropLateBackup(entry.key, uri);
      return true;
    } catch {
      if (entry.dirty && entry.uri === uri && !entry.autosaveTimer) this.scheduleBackup(entry);
      return false;
    }
  }

  /** Removes a backup written for a deleted file, unless a new file there has unsaved edits. */
  private dropLateBackup(key: ResourceKey, uri: ResourceUri): void {
    const current = this.entries.get(key);
    if (current?.dirty) this.scheduleBackup(current);
    else this.clearBackup(uri);
  }

  private clearBackup(uri: ResourceUri): void {
    void getEditorClient()
      .then((client) => client.clearBuffer({ uri }))
      .catch(() => undefined);
  }

  /**
   * The one place `dirty` changes. A buffer that turns clean by any route (save, undo back
   * to the disk text, the disk catching up, discard) loses its backup, so a backup exists
   * exactly while the buffer differs from disk.
   */
  private setDirty(entry: OpenFileEntryImpl, dirty: boolean, options: { force?: boolean } = {}) {
    const wasDirty = entry.dirty;
    runInAction(() => {
      entry.dirty = dirty;
      if (!dirty) entry.conflicted = false;
    });
    // A buffer that turns unsaved without an edit (the disk moved on during a save) needs one too.
    if (dirty && !wasDirty && !entry.autosaveTimer) this.scheduleBackup(entry);
    if (dirty || (!wasDirty && !options.force)) return;
    entry.autosaveTimer?.dispose();
    entry.autosaveTimer = null;
    this.clearBackup(entry.uri);
  }

  /**
   * Re-applies the crash-recovery copy of a buffer that opens without edits of its own: the
   * previous run ended before the change was saved or discarded. The disk version the edit
   * started from comes back with it, so a file changed since then is marked conflicted and
   * saving it asks which version to keep.
   */
  private async restoreBackup(
    entry: OpenFileEntryImpl,
    handle: FacetHandle,
    changeSeq = entry.changeSeq
  ): Promise<void> {
    if (entry.backupLookupInFlight) return;
    entry.backupLookupRetry?.dispose();
    entry.backupLookupRetry = null;
    entry.backupLookupSeq = changeSeq;
    entry.backupLookupInFlight = true;
    const uri = entry.uri;
    const current = () => entry.uri === uri && entry.slots.get(BUFFER_SLOT)?.handle === handle;
    try {
      const client = await getEditorClient();
      let backup: Awaited<ReturnType<typeof client.getBuffer>>;
      try {
        backup = await client.getBuffer({ uri });
      } catch (error) {
        log.warn('Backup lookup failed; will retry', error);
        if (current()) {
          entry.backupLookupRetry = this.clock.schedule(BACKUP_LOOKUP_RETRY_MS, () => {
            entry.backupLookupRetry = null;
            void this.restoreBackup(entry, handle, changeSeq);
          });
        }
        return;
      } finally {
        entry.backupLookupInFlight = false;
      }
      if (!backup || !current()) return;
      // Anything the user did meanwhile (edit, undo, save, discard) wins over the backup.
      if (entry.changeSeq !== changeSeq) return;
      if (entry.dirty || entry.lastDiskText === undefined) return;
      if (backup.content === entry.lastDiskText) {
        await client.clearBuffer({ uri });
        return;
      }
      this.silentSet(entry, handle, backup.content);
      this.reconcileDirty(entry);
      entry.baseEtag = backup.baseEtag ?? entry.lastDiskEtag;
      const diskChanged = entry.baseEtag !== entry.lastDiskEtag;
      runInAction(() => {
        entry.conflicted = diskChanged;
      });
      const decoded = decodeResourceUri(uri);
      const name = decoded.success ? (decoded.data.path.segments.at(-1) ?? 'a file') : 'a file';
      toast.info(`Unsaved changes to ${name} were restored`, {
        description: diskChanged
          ? 'The file on disk has changed since then. Saving will ask which version to keep.'
          : 'They were not saved before Emdash last closed.',
      });
    } catch (error) {
      log.warn('Failed to restore unsaved buffer', error);
    }
  }

  private retryBackupLookup(entry: OpenFileEntryImpl): void {
    if (!entry.backupLookupRetry) return;
    const handle = entry.slots.get(BUFFER_SLOT)?.handle;
    if (handle) void this.restoreBackup(entry, handle, entry.backupLookupSeq);
  }

  private reconcileDirty(entry: OpenFileEntryImpl): void {
    const handle = entry.slots.get(BUFFER_SLOT)?.handle;
    if (!handle || entry.lastDiskText === undefined) return;
    const dirty = handle.getText() !== entry.lastDiskText;
    this.setDirty(entry, dirty);
    if (!dirty) entry.baseEtag = entry.lastDiskEtag;
  }

  private silentSet(entry: OpenFileEntryImpl, handle: FacetHandle, text: string): void {
    if (handle.getText() === text) return;
    entry.applyingStoreEdit = true;
    try {
      handle.setText(text);
    } finally {
      entry.applyingStoreEdit = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Lifetimes
  // ---------------------------------------------------------------------------

  private releaseFacet(entry: OpenFileEntryImpl, slotKey: string): void {
    const slot = entry.slots.get(slotKey);
    if (!slot) return;
    slot.interest = Math.max(0, slot.interest - 1);
    if (slot.interest > 0) return;
    this.scheduleSlotEviction(entry, slotKey, slot);
  }

  private scheduleSlotEviction(entry: OpenFileEntryImpl, slotKey: string, slot: FacetSlot): void {
    // Dirty buffers never evict; eviction is re-evaluated on save/discard.
    if (slotKey === BUFFER_SLOT && entry.dirty) return;
    // Failed loads are never cached: error and orphaned state drops on last
    // release instead of lingering. Neither is a file deleted in Emdash: its watch
    // can miss a new file at the same path, which must load afresh.
    const facetStatus = slot.facet.kind === 'git' ? entry.gitStatuses.get(slotKey) : entry.status;
    const deleted = slot.facet.kind !== 'git' && entry.discardSeq > 0;
    if (deleted || facetStatus?.kind === 'error' || facetStatus?.kind === 'orphaned') {
      this.teardownSlot(entry, slotKey);
      return;
    }
    slot.lingerTimer?.dispose();
    slot.lingerTimer = this.clock.schedule(OPEN_FILE_LINGER_MS, () => {
      slot.lingerTimer = null;
      if (slot.interest > 0) return;
      if (slotKey === BUFFER_SLOT && entry.dirty) return;
      this.teardownSlot(entry, slotKey);
    });
  }

  /** Restarts the linger for a buffer whose dirty pin was lifted at zero interest. */
  private maybeScheduleBufferEviction(entry: OpenFileEntryImpl): void {
    const slot = entry.slots.get(BUFFER_SLOT);
    if (!slot || slot.interest > 0 || slot.lingerTimer || entry.dirty) return;
    this.scheduleSlotEviction(entry, BUFFER_SLOT, slot);
  }

  /**
   * Releases a facet's handle and wire subscription together; drops the entry
   * when its last facet goes.
   */
  private teardownSlot(entry: OpenFileEntryImpl, slotKey: string): void {
    const slot = entry.slots.get(slotKey);
    if (!slot) return;
    entry.slots.delete(slotKey);
    slot.lingerTimer?.dispose();
    slot.lingerTimer = null;
    this.resetSlotHandle(entry, slot);
    runInAction(() => {
      entry.facetHandles.delete(slotKey);
    });

    if (slot.facet.kind === 'git') {
      const binding = entry.gitSources.get(slotKey);
      entry.gitSources.delete(slotKey);
      if (binding) {
        binding.deadline?.dispose();
        void binding.scope.dispose();
      }
      runInAction(() => {
        entry.gitStatuses.delete(slotKey);
      });
    } else {
      if (slotKey === BUFFER_SLOT) {
        entry.autosaveTimer?.dispose();
        entry.autosaveTimer = null;
      }
      if (!entry.slots.has(BUFFER_SLOT) && !entry.slots.has(DISK_SLOT) && entry.diskSource) {
        const binding = entry.diskSource;
        entry.diskSource = null;
        binding.deadline?.dispose();
        void binding.scope.dispose();
        if (entry.slots.size > 0) this.recomputeGitDerivedStatus(entry);
      }
    }

    if (entry.slots.size === 0) this.entries.delete(entry.key);
  }

  /** Disposes a slot's handle and stales any in-flight handle creation. */
  private resetSlotHandle(entry: OpenFileEntryImpl, slot: FacetSlot): void {
    if (slot.facet.kind === 'buffer') {
      entry.backupLookupRetry?.dispose();
      entry.backupLookupRetry = null;
    }
    slot.epoch += 1;
    slot.pendingHandle = false;
    slot.unsubscribeChange?.();
    slot.unsubscribeChange = null;
    slot.handle?.dispose();
    slot.handle = null;
  }
}

/** Stores `content` as the backup, or removes the backup when it is over the size cap. */
function writeBackupRow(
  client: Awaited<ReturnType<typeof getEditorClient>>,
  uri: ResourceUri,
  content: string,
  baseEtag: string | undefined
): Promise<void> {
  return content.length <= MAX_BUFFER_BACKUP_CHARS
    ? client.saveBuffer({ uri, content, baseEtag })
    : client.clearBuffer({ uri });
}

/** Makes the backup at `uri` match `content`, removing it when nothing is unsaved. */
async function replaceBackupRow(
  uri: ResourceUri,
  content: string | undefined,
  baseEtag: string | undefined
): Promise<void> {
  try {
    const client = await getEditorClient();
    if (content === undefined) await client.clearBuffer({ uri });
    else await writeBackupRow(client, uri, content, baseEtag);
  } catch (error) {
    log.warn('Failed to update the backup of a renamed file', error);
  }
}

/** One per app, never per workspace, so a file opened from two workspaces shares one entry. */
export const openFileStore = new OpenFileStore();

/** Writes pending backups as soon as the window loses focus or is hidden; returns a disposer. */
export function flushBackupsWhenWindowLeaves(
  store: Pick<OpenFileStore, 'flushPendingBackups'>,
  win: EventTarget,
  doc: EventTarget & { readonly visibilityState: string }
): () => void {
  const flush = () => void store.flushPendingBackups();
  const onVisibilityChange = () => {
    if (doc.visibilityState === 'hidden') flush();
  };
  win.addEventListener('blur', flush);
  doc.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    win.removeEventListener('blur', flush);
    doc.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
