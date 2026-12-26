import { err, ok, type Result } from '@emdash/shared';
import { makeAutoObservable, observable } from 'mobx';
import type { ModalDismissed, ModalDismissReason } from '@core/primitives/modals/react';

type ResolveOpen = (outcome: Result<unknown, ModalDismissed>) => void;

export interface ModalStackEntry {
  readonly key: number;
  readonly id: string;
  readonly args: Record<string, unknown>;
  readonly closeGuardActive: boolean;
  readonly closing: boolean;
}

interface ModalEntry extends ModalStackEntry {
  resolveOpen: ResolveOpen | null;
}

export class ModalStore {
  stack: ModalEntry[] = [];
  previousFocus: HTMLElement | null = null;
  private nextKey = 1;

  constructor() {
    makeAutoObservable<this, 'nextKey'>(this, {
      stack: observable.shallow,
      previousFocus: observable.ref,
      nextKey: false,
    });
  }

  open(id: string, props: unknown): Promise<Result<unknown, ModalDismissed>> {
    let resolveOpen!: ResolveOpen;
    const outcome = new Promise<Result<unknown, ModalDismissed>>((resolve) => {
      resolveOpen = resolve;
    });
    this.activateModal(id, props as Record<string, unknown>, resolveOpen);
    return outcome;
  }

  completeEntry(key: number, result: unknown): void {
    const entry = this.findEntry(key);
    if (!entry || entry.closing) return;
    entry.resolveOpen?.(ok(result));
    this.scheduleEntryClose(entry);
  }

  dismissEntry(key: number, reason: ModalDismissReason = 'explicit'): void {
    const entry = this.findEntry(key);
    if (!entry || entry.closing) return;
    entry.resolveOpen?.(err<ModalDismissed>({ type: 'modal_dismissed', reason }));
    this.scheduleEntryClose(entry);
  }

  dismissAll(reason: ModalDismissReason = 'explicit'): void {
    for (const entry of this.stack.slice().reverse()) {
      if (!entry.closing) {
        this.dismissEntry(entry.key, reason);
      }
    }
  }

  setEntryCloseGuard(key: number, active: boolean): void {
    const entry = this.findEntry(key);
    if (!entry || entry.closing) return;
    this.replaceEntry(entry, { closeGuardActive: active });
  }

  /** True once the entry is closing or gone; read live, so it is current before any re-render. */
  isEntryClosing(key: number): boolean {
    return this.findEntry(key)?.closing ?? true;
  }

  removeEntry(key: number): void {
    this.stack = this.stack.filter((entry) => entry.key !== key);
  }

  consumePreviousFocus(): HTMLElement | null {
    const previousFocus = this.previousFocus;
    this.previousFocus = null;
    return previousFocus;
  }

  get isOpen(): boolean {
    return this.topOpenEntry !== null;
  }

  get topEntry(): ModalEntry | null {
    return this.stack[this.stack.length - 1] ?? null;
  }

  private get topOpenEntry(): ModalEntry | null {
    for (let index = this.stack.length - 1; index >= 0; index -= 1) {
      const entry = this.stack[index];
      if (!entry.closing) return entry;
    }
    return null;
  }

  private activateModal(id: string, args: Record<string, unknown>, resolveOpen: ResolveOpen): void {
    const topEntry = this.topEntry;
    if (!topEntry && typeof document !== 'undefined') {
      this.previousFocus = document.activeElement as HTMLElement | null;
    }

    const entry: ModalEntry = {
      key: this.nextKey++,
      id,
      args,
      resolveOpen,
      closeGuardActive: false,
      closing: false,
    };

    if (topEntry?.closing) {
      this.replaceEntry(topEntry, entry);
      return;
    }

    this.stack = [...this.stack, entry];
  }

  private scheduleEntryClose(entry: ModalEntry): void {
    this.replaceEntry(entry, { resolveOpen: null, closeGuardActive: false, closing: true });
    if (typeof document === 'undefined') {
      queueMicrotask(() => this.removeEntry(entry.key));
    }
  }

  private findEntry(key: number): ModalEntry | undefined {
    return this.stack.find((entry) => entry.key === key);
  }

  private replaceEntry(entry: ModalEntry, patch: Partial<ModalEntry>): void {
    this.stack = this.stack.map((current) =>
      current.key === entry.key ? { ...current, ...patch } : current
    );
  }
}

export const modalStore = new ModalStore();
