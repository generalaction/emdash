import { createEmitter } from '@emdash/shared';
import { makeAutoObservable, observable } from 'mobx';
import type { HistoryEntry } from '../api';

const MAX_STACK_SIZE = 50;

/** Collapses adjacent identical entries that appear after a prune. */
function flattenWithCursor(
  entries: HistoryEntry[],
  predicate: (entry: HistoryEntry) => boolean,
  oldIndex: number
): { entries: HistoryEntry[]; index: number } {
  const removed = entries.map(predicate);
  const oldEntry = entries[oldIndex];
  const flattened: HistoryEntry[] = [];
  const sourceRanges: Array<{ first: number; last: number }> = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (removed[index]) continue;
    if (flattened.at(-1)?.key === entry.key) {
      flattened[flattened.length - 1] = entry;
      sourceRanges[sourceRanges.length - 1]!.last = index;
    } else {
      flattened.push(entry);
      sourceRanges.push({ first: index, last: index });
    }
  }

  if (flattened.length === 0) return { entries: flattened, index: -1 };

  if (oldEntry && !removed[oldIndex]) {
    const current = sourceRanges.findIndex(
      (sourceRange, index) =>
        sourceRange.first <= oldIndex &&
        sourceRange.last >= oldIndex &&
        flattened[index]!.key === oldEntry.key
    );
    if (current !== -1) return { entries: flattened, index: current };
  }

  const survivingCursor = sourceRanges.findIndex(
    (sourceRange) => sourceRange.first <= oldIndex && sourceRange.last >= oldIndex
  );
  if (survivingCursor !== -1) return { entries: flattened, index: survivingCursor };

  let previous = -1;
  for (let index = sourceRanges.length - 1; index >= 0; index--) {
    if (sourceRanges[index]!.first < oldIndex) {
      previous = index;
      break;
    }
  }
  if (previous !== -1) return { entries: flattened, index: previous };

  const next = sourceRanges.findIndex((sourceRange) => sourceRange.first > oldIndex);
  return {
    entries: flattened,
    index: next === -1 ? flattened.length - 1 : next,
  };
}

/**
 * Tracks chronological view refs and participant locations. Traversals push,
 * refinements annotate, and applying history entries suppresses recording.
 */
export class NavigationHistoryStore {
  entries: HistoryEntry[] = [];
  index = -1;
  readonly onDidChange = createEmitter<void>();

  private applying = false;

  constructor() {
    makeAutoObservable(this, {
      entries: observable.shallow,
      onDidChange: false,
      canGoBack: true,
      canGoForward: true,
    });
  }

  get canGoBack(): boolean {
    return this.index > 0;
  }

  get canGoForward(): boolean {
    return this.index < this.entries.length - 1;
  }

  get current(): HistoryEntry | undefined {
    return this.entries[this.index];
  }

  get isApplying(): boolean {
    return this.applying;
  }

  record(entry: HistoryEntry): void {
    if (this.applying) return;

    if (this.current?.key === entry.key) {
      this.entries[this.index] = entry;
      this.onDidChange.emit(undefined);
      return;
    }

    this.entries.splice(this.index + 1);
    this.entries.push(entry);

    if (this.entries.length > MAX_STACK_SIZE) {
      this.entries.shift();
    } else {
      this.index++;
    }
    this.onDidChange.emit(undefined);
  }

  annotate(entry: HistoryEntry): void {
    if (this.applying || !this.current) return;
    this.entries[this.index] = entry;
    this.onDidChange.emit(undefined);
  }

  nearestBefore(predicate: (entry: HistoryEntry) => boolean): HistoryEntry | undefined {
    for (let index = this.index - 1; index >= 0; index--) {
      const entry = this.entries[index]!;
      if (predicate(entry)) return entry;
    }
    return undefined;
  }

  back(apply: (entry: HistoryEntry) => boolean): void {
    this.traverse(-1, apply);
  }

  forward(apply: (entry: HistoryEntry) => boolean): void {
    this.traverse(1, apply);
  }

  /**
   * Removes all entries matching the predicate, then collapses adjacent
   * identical entries so no-op back steps are not created.
   * The cursor is clamped to the surviving entry nearest the removed position.
   *
   */
  prune(predicate: (entry: HistoryEntry) => boolean): void {
    const oldIndex = this.index;
    const result = flattenWithCursor(this.entries, predicate, oldIndex);
    this.entries = result.entries;
    this.index = result.index;
    this.onDidChange.emit(undefined);
  }

  replace(entries: readonly HistoryEntry[], index: number): void {
    this.entries = entries.slice(-MAX_STACK_SIZE);
    const removed = Math.max(0, entries.length - this.entries.length);
    this.index =
      this.entries.length === 0
        ? -1
        : Math.min(Math.max(index - removed, 0), this.entries.length - 1);
    this.onDidChange.emit(undefined);
  }

  private traverse(direction: -1 | 1, apply: (entry: HistoryEntry) => boolean): void {
    while (direction === -1 ? this.index > 0 : this.index < this.entries.length - 1) {
      const targetIndex = this.index + direction;
      const target = this.entries[targetIndex]!;
      this.applying = true;
      let accepted: boolean;
      try {
        accepted = apply(target);
      } finally {
        this.applying = false;
      }

      if (accepted) {
        this.index = targetIndex;
        this.onDidChange.emit(undefined);
        return;
      }

      this.entries.splice(targetIndex, 1);
      if (direction === -1) this.index--;
      this.onDidChange.emit(undefined);
    }
  }
}

export type { HistoryEntry };
