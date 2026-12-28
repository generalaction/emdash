import {
  containsAbsolute,
  hostFileRef,
  parseNativeAbsolute,
} from '@emdash/core/primitives/path/api';
import { type Result } from '@emdash/shared';
import { createScope, type Run, type Scope } from '@emdash/shared/concurrency';
import { normalizeFileTreePath } from '@emdash/ui/react/components';
import { toast } from '@emdash/ui/react/primitives';
import { action, computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import {
  isDeletedWith,
  type DeletedTarget,
} from '@core/features/editor/api/browser/open-file-store/deleted-target';
import {
  openFileStore,
  type OpenFileEntry,
} from '@core/features/editor/api/browser/open-file-store/open-file-store';
import type {
  FilePayload,
  FileTabResource,
} from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import type { TaskEditorTreeState } from '@core/features/tasks/contributions/mementos';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { log } from '@core/primitives/logging/browser/logger';
import type { MementoHandle } from '@core/primitives/mementos/browser';
import type { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import { allOpenFileResources } from '../../../../browser/task-editor/pane-selectors';
import {
  FilesStore,
  type TreeMutationError,
} from '../../../../browser/task-editor/stores/files-store';

export type RevealFileRequest =
  | { id: number; path: string; status: 'ready' }
  | { id: number; path: string; status: 'error'; error: TreeMutationError };

/**
 * Manages file persistence (save, conflict resolution) and sidebar navigation state.
 *
 * Content state lives in the app-global OpenFileStore; file tabs hold the
 * leases. This store focuses on save commands, conflict resolution, and the
 * sidebar file tree.
 */
export class EditorViewStore {
  /** Files whose save hit a disk conflict, asked about one at a time in this order. */
  pendingConflictPaths: string[] = [];
  private conflictPrompt: { stop: () => void; users: number } | null = null;

  /**
   * Above 0 while the task-level search command waits for the sidebar input to take focus;
   * the file tree consumes it once the input is focused.
   */
  fileSearchFocusRequest = 0;

  /** One-shot presentation request consumed by the file tree after Runtime reveal settles. */
  revealFileRequest: RevealFileRequest | null = null;

  /**
   * Per-view file-tree projection store. Created when the task session starts (`startFiles`) and
   * torn down on suspend (`disposeFiles`), so projection state lives with this view's expansion
   * state rather than being shared across all tasks on the same workspace.
   */
  files: FilesStore | null = null;

  private readonly projectId: string;
  private readonly workspaceId: string;
  private readonly paneLayout: PaneLayoutStore;
  private readonly revealScope: Scope;
  private nextRevealFileRequestId = 1;
  private activeRevealFileRequestId = 0;
  private activeRevealRun: Run<Result<string[], TreeMutationError>> | null = null;
  private disposeFilesExpansion: (() => void) | null = null;
  /** Settles, never rejecting, once every rename so far has moved its open files. */
  private retargeting: Promise<unknown> = Promise.resolve();

  constructor(
    paneLayout: PaneLayoutStore,
    projectId: string,
    workspaceId: string,
    private readonly treeHandle: MementoHandle<TaskEditorTreeState>,
    private readonly hostAccess?: ProjectHostAccess
  ) {
    this.paneLayout = paneLayout;
    this.projectId = projectId;
    this.workspaceId = workspaceId;
    this.revealScope = createScope({ label: `editor-view:${workspaceId}:reveal` });

    makeObservable<EditorViewStore, 'treeHandle'>(this, {
      pendingConflictPaths: observable,
      fileSearchFocusRequest: observable,
      revealFileRequest: observable.struct,
      files: observable.ref,
      expandedPaths: computed.struct,
      requestFileSearchFocus: action,
      consumeFileSearchFocusRequest: action,
      consumeRevealFileRequest: action,
      treeHandle: false,
    });
  }

  get expandedPaths(): Set<string> {
    return new Set(this.treeHandle.value.expandedPaths);
  }

  requestFileSearchFocus(): void {
    this.fileSearchFocusRequest += 1;
  }

  consumeFileSearchFocusRequest(): void {
    this.fileSearchFocusRequest = 0;
  }

  async revealFile(path: string): Promise<void> {
    const id = this.nextRevealFileRequestId;
    this.nextRevealFileRequestId += 1;
    this.activeRevealFileRequestId = id;
    this.activeRevealRun?.cancel(new Error('File reveal superseded'));
    runInAction(() => {
      this.revealFileRequest = null;
    });

    const files = this.files;
    if (!files) {
      this.presentRevealFileError(id, path, {
        type: 'unavailable',
        message: 'File tree is unavailable',
      });
      return;
    }
    const target = parseNativeAbsolute(path);
    if (target.success && !containsAbsolute(hostPathFromNative(files.rootPath), target.data)) {
      return;
    }
    if (files.isTreeExcluded(path)) return;
    const run = this.revealScope.run(`reveal:${id}`, (signal) =>
      files.revealFile(path, { signal })
    );
    this.activeRevealRun = run;
    const exit = await run.exit;
    if (this.activeRevealRun === run) this.activeRevealRun = null;
    if (this.activeRevealFileRequestId !== id) return;
    if (exit.kind === 'cancelled') return;
    if (exit.kind === 'failure') {
      this.presentRevealFileError(id, path, {
        type: 'unavailable',
        message: exit.error instanceof Error ? exit.error.message : String(exit.error),
      });
      return;
    }
    const result = exit.value;
    if (!result.success) {
      this.presentRevealFileError(id, path, result.error);
      return;
    }
    this.expandPaths(result.data);
    runInAction(() => {
      this.revealFileRequest = { id, path, status: 'ready' };
    });
  }

  consumeRevealFileRequest(id: number): void {
    if (this.revealFileRequest?.id === id) this.revealFileRequest = null;
  }

  /** Opens the per-view file-tree projection. Idempotent. */
  startFiles(workspacePath: string, sshConnectionId?: string): void {
    if (this.files) return;
    const store = new FilesStore(
      this.projectId,
      this.workspaceId,
      workspacePath,
      sshConnectionId,
      this.hostAccess
    );
    runInAction(() => {
      this.files = store;
    });
    // The open folders decide which listings the projection subscribes to.
    this.disposeFilesExpansion = reaction(
      () => this.expandedPaths,
      (paths) => store.setExpandedPaths(paths),
      { fireImmediately: true }
    );
    void store.start();
  }

  /** Closes the projection subscription and clears the per-view tree state. */
  disposeFiles(): void {
    const store = this.files;
    this.disposeFilesExpansion?.();
    this.disposeFilesExpansion = null;
    this.activeRevealRun?.cancel(new Error('File tree disposed'));
    this.activeRevealRun = null;
    runInAction(() => {
      this.files = null;
      this.activeRevealFileRequestId = this.nextRevealFileRequestId;
      this.nextRevealFileRequestId += 1;
      this.revealFileRequest = null;
    });
    store?.dispose();
  }

  /** Union of all open file resources across all panes. */
  get openFileResources(): FileTabResource[] {
    return allOpenFileResources(this.paneLayout);
  }

  /** Union of all open file paths across all panes (deduplicated). */
  get openFilePaths(): string[] {
    return [...new Set(this.openFileResources.map((r) => r.path))];
  }

  expandPath(path: string): void {
    this.expandPaths([path]);
  }

  expandPaths(paths: readonly string[]): void {
    this.treeHandle.update((current) => ({
      ...current,
      expandedPaths: [...new Set([...current.expandedPaths, ...paths])],
    }));
  }

  collapsePath(path: string): void {
    this.collapsePaths([path]);
  }

  collapsePaths(paths: readonly string[]): void {
    const removed = new Set(paths);
    this.treeHandle.update((current) => ({
      ...current,
      expandedPaths: current.expandedPaths.filter((candidate) => !removed.has(candidate)),
    }));
  }

  /**
   * Rewrites open tabs after a rename/move: re-keys the OpenFileStore entry
   * first (preserving buffer text and dirty state under the new identity),
   * then retargets the pane entries so the replacement tab resources acquire
   * the re-keyed entry. Tabs of a file whose unsaved text could not move stay
   * at the old path, where that text still is.
   */
  retargetOpenFiles(oldPath: string, newPath: string): Promise<void> {
    const run = this.moveOpenFiles(oldPath, newPath);
    this.retargeting = Promise.allSettled([this.retargeting, run]);
    return run;
  }

  private async moveOpenFiles(oldPath: string, newPath: string): Promise<void> {
    const normalizedOld = normalizeTreePath(oldPath);
    const normalizedNew = normalizeTreePath(newPath);
    const retargets: Array<() => void> = [];
    const rekeyed = new Set<string>();
    const kept = new Set<string>();

    for (const { pane } of this.paneLayout.groups) {
      for (const tab of pane.resolvedTabs) {
        if (tab.kind !== 'file') continue;
        const resource = tab.resource as FileTabResource;
        if (!isPathAffected(resource.path, normalizedOld)) continue;
        const rewritten = rewriteAffectedPath(resource.path, normalizedOld, normalizedNew);
        const ref = resource.ref;
        if (ref && !rekeyed.has(resource.path)) {
          rekeyed.add(resource.path);
          const newRef = hostFileRef(ref.host, hostPathFromNative(rewritten));
          if ((await openFileStore.rekey(ref, newRef)) === 'kept-old-path') {
            kept.add(resource.path);
            const name = normalizeTreePath(resource.path).split('/').at(-1);
            toast.info(`Unsaved changes to ${name} are still in its old tab`, {
              description: `The file at the new path has unsaved changes too. Create ${name} again at its old path to get these back.`,
            });
          }
        }
        if (kept.has(resource.path)) continue;
        retargets.push(() => {
          pane.retargetEntry(tab.tabId, {
            state: { path: rewritten } satisfies FilePayload,
          });
        });
      }
    }

    for (const retarget of retargets) retarget();
    this.retargetExpandedPaths(normalizedOld, normalizedNew);
  }

  /**
   * Follows a delete made in the file tree: discards what was unsaved at the deleted path and
   * closes its tabs in every pane without asking. A rename still moving its open files is
   * waited for, so their text cannot arrive at the deleted path afterwards.
   */
  async discardDeleted(target: DeletedTarget): Promise<void> {
    await this.retargeting;
    openFileStore.discardDeleted(target);
    // A copy, because a split pane whose last tab closes leaves `groups` during the loop.
    for (const { pane } of [...this.paneLayout.groups]) {
      for (const tab of pane.resolvedTabs) {
        if (tab.kind !== 'file') continue;
        const { ref } = tab.resource as FileTabResource;
        if (ref && isDeletedWith(target, ref)) pane.closeTab(tab.tabId);
      }
    }
    // A conflict still queued here would ask about a new file created at the same path.
    runInAction(() => {
      this.pendingConflictPaths = this.pendingConflictPaths.filter(
        (path) => !isDeletedWith(target, hostFileRef(target.ref.host, hostPathFromNative(path)))
      );
    });
  }

  async saveFile(filePath: string): Promise<void> {
    if (this.hostAccess?.liveAction.kind === 'disabled') return;
    const entry = this.openEntryForPath(filePath);
    if (!entry?.dirty) return;

    if (entry.conflicted) {
      this.queueConflict(filePath);
      return;
    }

    try {
      const result = await openFileStore.save(entry);
      if (!result.success) {
        if (result.error.type === 'conflict') this.queueConflict(filePath);
        // Other save failures show in the editor itself (conflict, deleted, read-only).
        if (result.error.type === 'too-large') {
          toast.error('Save failed', { description: result.error.message });
        }
        log.error('[EditorViewStore] Failed to save file:', filePath, result.error);
      }
    } catch (error) {
      log.error('[EditorViewStore] Error saving file:', error);
    }
  }

  async saveAllFiles(): Promise<void> {
    for (const resource of this.openFileResources) {
      if (resource.entry?.dirty) await this.saveFile(resource.path);
    }
  }

  /**
   * Resolves the pending conflict on `path`: either reloads the buffer from disk ("Accept
   * Incoming") or writes the user's buffer to disk ("Keep Mine"). A write that fails is
   * reported and the question stays, since the file is still unsaved.
   */
  async resolveConflict(path: string, accept: boolean): Promise<void> {
    if (!this.pendingConflictPaths.includes(path)) return;
    this.dismissConflict(path);
    if (this.hostAccess?.liveAction.kind === 'disabled') return;
    const entry = this.openEntryForPath(path);
    if (!entry) return;

    if (accept) {
      openFileStore.reloadFromDisk(entry);
    } else {
      try {
        const result = await openFileStore.save(entry, { overwrite: true });
        if (!result.success) {
          log.error('[EditorViewStore] Failed to overwrite file:', path, result.error);
          this.keepUnresolvedConflict(
            path,
            result.error.type === 'too-large' ? result.error.message : undefined
          );
        }
      } catch (error) {
        log.error('[EditorViewStore] Error overwriting file:', error);
        this.keepUnresolvedConflict(path);
      }
    }
  }

  private keepUnresolvedConflict(
    path: string,
    description = 'Your changes to this file are still unsaved.'
  ): void {
    toast.error('Save failed', { description });
    this.queueConflict(path);
  }

  /** Closes the question for `path` without a choice; the file stays conflicted. */
  dismissConflict(path: string): void {
    runInAction(() => {
      this.pendingConflictPaths = this.pendingConflictPaths.filter((p) => p !== path);
    });
  }

  /** Every pane of this task attaches; only one prompt runs per task. */
  attachConflictPrompt(prompt: ConflictPrompt): () => void {
    if (!this.conflictPrompt) {
      this.conflictPrompt = { stop: promptForPendingConflicts(this, prompt), users: 0 };
    }
    const attached = this.conflictPrompt;
    attached.users += 1;
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      attached.users -= 1;
      if (attached.users > 0 || this.conflictPrompt !== attached) return;
      attached.stop();
      this.conflictPrompt = null;
    };
  }

  private queueConflict(path: string): void {
    if (this.pendingConflictPaths.includes(path)) return;
    runInAction(() => {
      this.pendingConflictPaths = [...this.pendingConflictPaths, path];
    });
  }

  dispose(): void {
    this.conflictPrompt?.stop();
    this.conflictPrompt = null;
    this.disposeFiles();
    void this.revealScope.dispose();
  }

  private openEntryForPath(filePath: string): OpenFileEntry | undefined {
    return this.openFileResources.find((resource) => resource.path === filePath)?.entry;
  }

  private presentRevealFileError(id: number, path: string, error: TreeMutationError): void {
    if (this.activeRevealFileRequestId !== id) return;
    runInAction(() => {
      this.revealFileRequest = { id, path, status: 'error', error };
    });
  }

  private retargetExpandedPaths(oldPath: string, newPath: string): void {
    this.treeHandle.update((current) => ({
      ...current,
      expandedPaths: [
        ...new Set(
          current.expandedPaths.map((candidate) =>
            isPathAffected(candidate, oldPath)
              ? rewriteAffectedPath(candidate, oldPath, newPath)
              : candidate
          )
        ),
      ],
    }));
  }
}

function normalizeTreePath(path: string): string {
  return normalizeFileTreePath(path);
}

function isPathAffected(candidate: string, oldPath: string): boolean {
  const normalized = normalizeTreePath(candidate);
  return normalized === oldPath || normalized.startsWith(`${oldPath}/`);
}

function rewriteAffectedPath(candidate: string, oldPath: string, newPath: string): string {
  const normalized = normalizeTreePath(candidate);
  if (normalized === oldPath) return newPath;
  return `${newPath}${normalized.slice(oldPath.length)}`;
}

export type ConflictPrompt = (
  filePath: string,
  isFileOpen: () => boolean
) => Promise<Result<boolean, unknown>>;

/**
 * Asks about the first pending conflict on an open file, waits until that dialog is settled,
 * then moves to the next, so dialogs never stack. Each answer applies to the file it was asked
 * for; a dialog closed without a choice (including because its file was closed) leaves that
 * file conflicted, so its next save asks again. A reaction, not an autorun: opening a modal
 * reads and writes the modal stack, which inside an autorun re-triggered it until MobX gave up.
 */
export function promptForPendingConflicts(
  view: Pick<
    EditorViewStore,
    'pendingConflictPaths' | 'openFilePaths' | 'resolveConflict' | 'dismissConflict'
  >,
  prompt: ConflictPrompt
): () => void {
  const nextPath = () =>
    view.pendingConflictPaths.find((path) => view.openFilePaths.includes(path)) ?? null;
  let asking = false;
  let stopped = false;
  const askNext = () => {
    const filePath = nextPath();
    if (asking || stopped || !filePath) return;
    asking = true;
    void prompt(filePath, () => view.openFilePaths.includes(filePath))
      .then(
        (outcome) =>
          outcome.success
            ? view.resolveConflict(filePath, outcome.data)
            : view.dismissConflict(filePath),
        () => view.dismissConflict(filePath)
      )
      .finally(() => {
        asking = false;
        askNext();
      });
  };
  const stopReaction = reaction(nextPath, askNext, { fireImmediately: true });
  return () => {
    stopped = true;
    stopReaction();
  };
}

/** Dismisses a conflict dialog once its file is no longer open; returns a disposer. */
export function dismissWhenFileCloses(isFileOpen: () => boolean, dismiss: () => void): () => void {
  return reaction(
    isFileOpen,
    (open) => {
      if (!open) dismiss();
    },
    { fireImmediately: true }
  );
}
