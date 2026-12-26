import type { FileContentModel } from '@emdash/core/runtimes/files/api';
import { err, ok } from '@emdash/shared';
import { stableStringify } from '@emdash/shared/util';
import { cell, expose, snapshot, type Cell } from '@emdash/wire/state';
import { filesWireContract, type FilesContentKey } from '@core/features/files/api';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import type { FacetDescriptor, FacetHandle } from '../facet-handle';

/** In-memory facet handle: the binder seam `MonacoFacetBinder` implements over Monaco. */
export class FakeFacetHandle implements FacetHandle {
  readonly descriptor: FacetDescriptor;
  readOnly: boolean;
  disposed = false;
  private text: string;
  private readonly listeners = new Set<() => void>();

  constructor(descriptor: FacetDescriptor) {
    this.descriptor = descriptor;
    this.readOnly = descriptor.readonly;
    this.text = descriptor.initialText;
  }

  getText(): string {
    return this.text;
  }

  setReadOnly(readOnly: boolean): void {
    this.readOnly = readOnly;
  }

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
    this.disposed = true;
    this.listeners.clear();
  }
}

export function textContent(
  content: string,
  etag: string
): Extract<FileContentModel, { kind: 'text' }> {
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

export type ContentCells = Map<string, Cell<FileContentModel | undefined>>;

/** Content cells by key, created loading on first use. Pass `cells` to keep them across stores. */
export function createContentCells(
  cells: ContentCells = new Map()
): (key: FilesContentKey) => Cell<FileContentModel | undefined> {
  return (key) => {
    const id = stableStringify(key);
    let existing = cells.get(id);
    if (!existing) {
      existing = cell<FileContentModel | undefined>(undefined);
      existing.set(undefined, { status: 'loading', notify: false });
      cells.set(id, existing);
    }
    return existing;
  };
}

/** Serves `cellFor` as the files content model; writes check the etag precondition. */
export function exposeWritableContent(cellFor: ReturnType<typeof createContentCells>) {
  let writes = 0;
  return expose(
    filesWireContract.content,
    { content: (key) => cellFor(key) },
    {
      lingerMs: 0,
      mutations: {
        write: async (context) => {
          const contentCell = cellFor(context.key);
          const current = snapshot(contentCell).value;
          const etag = current?.kind === 'text' ? current.etag : '';
          const precondition = context.input.precondition;
          if (precondition.kind === 'etag' && precondition.etag !== etag) {
            return err({
              type: 'etag-mismatch' as const,
              path: 'file.ts',
              expected: precondition.etag,
              actual: etag,
            });
          }
          writes += 1;
          const revision = contentCell.update(
            () => textContent(context.input.content, `write-${writes}`),
            { mutationIds: [context.mutationId] }
          );
          await context.observed('content', revision);
          return ok(undefined);
        },
      },
    }
  );
}
