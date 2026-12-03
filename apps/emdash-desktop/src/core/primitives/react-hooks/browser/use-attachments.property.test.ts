// @vitest-environment jsdom

import fc from 'fast-check';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAttachments } from './use-attachments';

// Law: after any interleaving of addFiles (paste / drop / picker), removeAttachment, reset and
// drag enter/leave — including several calls inside one React batch, before a re-render — the
// rendered attachment list is exactly the files added and not removed, in order; every preview
// URL the hook created is revoked exactly once, when its attachment is removed or reset, or
// when the hook unmounts; and the drop highlight is on iff more drag-enters than drag-leaves are
// outstanding (a stray leave never drives the count below zero).
//
// Guards PR#1883:
// - 4dc289baf9: the attachment ref was updated inside the setState updater, so a remove in the
//   same batch as an add read a stale list and never revoked (leaked) the removed preview URL.
// - 94cac73ab1: preview URLs were never revoked, and a stray dragleave drove the drag counter
//   negative so the next dragenter no longer lit the drop highlight.

type Op = { kind: 'add'; count: number } | { kind: 'remove'; index: number } | { kind: 'reset' };

type Hook = ReturnType<typeof useAttachments>;

interface Model {
  /** Input files, by creation number, that should be listed now, in order. */
  files: number[];
  dragDepth: number;
  /** Files whose attachment was removed or reset: each preview URL must be revoked exactly once. */
  removed: Set<number>;
}

interface Real {
  current: () => Hook;
  /** Creation number of every input File handed to the hook. */
  fileIds: Map<File, number>;
  /** Preview URLs created per file creation number, in creation order. */
  urlsByFile: Map<number, string[]>;
  revoked: Map<string, number>;
  nextFile: () => File;
}

const fakeEvent = () =>
  ({
    preventDefault() {},
    stopPropagation() {},
    dataTransfer: { files: [] },
  }) as unknown as React.DragEvent;

function checkAgreement(model: Model, real: Real) {
  const hook = real.current();
  // The listed files are exactly the input files still expected, by identity and order.
  expect(hook.attachments.map((a) => real.fileIds.get(a.file) ?? -1)).toEqual(model.files);
  // Every file ever added got exactly one preview URL, and each listing shows its own file's URL.
  for (const [id, urls] of real.urlsByFile) {
    expect(urls, `preview URLs created for file ${id}`).toHaveLength(1);
  }
  expect(hook.attachments.map((a) => a.previewUrl)).toEqual(
    model.files.map((id) => real.urlsByFile.get(id)?.[0])
  );
  expect(hook.isDraggingOver).toBe(model.dragDepth > 0);
  for (const [id, urls] of real.urlsByFile) {
    for (const url of urls) {
      const times = real.revoked.get(url) ?? 0;
      expect(times, `revocations of ${url}`).toBe(model.removed.has(id) ? 1 : 0);
    }
  }
}

class BatchCommand implements fc.Command<Model, Real> {
  constructor(readonly ops: Op[]) {}
  check() {
    return true;
  }
  run(model: Model, real: Real) {
    act(() => {
      const hook = real.current();
      for (const op of this.ops) {
        if (op.kind === 'add') {
          const files = Array.from({ length: op.count }, real.nextFile);
          // addFiles is reached through the picker input change handler.
          hook.handleFileInputChange({
            target: { files, value: 'x' },
          } as unknown as React.ChangeEvent<HTMLInputElement>);
          for (const file of files) model.files.push(real.fileIds.get(file) ?? -1);
        } else if (op.kind === 'remove') {
          hook.removeAttachment(op.index);
          const [id] = model.files.splice(op.index, 1);
          if (id !== undefined) model.removed.add(id);
        } else {
          hook.reset();
          for (const id of model.files) model.removed.add(id);
          model.files = [];
          model.dragDepth = 0;
        }
      }
    });
    checkAgreement(model, real);
  }
  toString() {
    return `batch(${this.ops
      .map((op) =>
        op.kind === 'add'
          ? `add ${op.count}`
          : op.kind === 'remove'
            ? `remove ${op.index}`
            : 'reset'
      )
      .join(', ')})`;
  }
}

class DragCommand implements fc.Command<Model, Real> {
  constructor(readonly kind: 'enter' | 'leave') {}
  check() {
    return true;
  }
  run(model: Model, real: Real) {
    act(() => {
      if (this.kind === 'enter') real.current().handleDragEnter(fakeEvent());
      else real.current().handleDragLeave(fakeEvent());
    });
    model.dragDepth =
      this.kind === 'enter' ? model.dragDepth + 1 : Math.max(0, model.dragDepth - 1);
    checkAgreement(model, real);
  }
  toString() {
    return `drag${this.kind}`;
  }
}

const op: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('add' as const),
      count: fc.integer({ min: 1, max: 3 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant('remove' as const), index: fc.nat({ max: 5 }) }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'reset' as const }) }
);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

// Backstop only: each attempt restores its own spies in its finally block.
afterEach(() => {
  vi.restoreAllMocks();
});

// Each run mounts React trees; at high run counts this exceeds Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = {
  interruptAfterTimeLimit: Math.floor(timeout * 0.8),
  markInterruptAsFailure: true,
};

describe('useAttachments', () => {
  it(
    'keeps the list in step with every add/remove and revokes each preview URL exactly once',
    () => {
      fc.assert(
        fc.property(
          fc.commands(
            [
              fc.array(op, { minLength: 1, maxLength: 4 }).map((ops) => new BatchCommand(ops)),
              fc.constantFrom('enter' as const, 'leave' as const).map((k) => new DragCommand(k)),
            ],
            { maxCommands: 12 }
          ),
          (cmds) => {
            let urlCounter = 0;
            let fileCounter = 0;
            const fileIds = new Map<File, number>();
            const urlsByFile = new Map<number, string[]>();
            const revoked = new Map<string, number>();
            const createSpy = vi
              .spyOn(URL, 'createObjectURL')
              .mockImplementation((obj: Blob | MediaSource) => {
                const url = `blob:preview-${urlCounter++}`;
                const id = obj instanceof File ? (fileIds.get(obj) ?? -1) : -1;
                urlsByFile.set(id, [...(urlsByFile.get(id) ?? []), url]);
                return url;
              });
            const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
              revoked.set(url, (revoked.get(url) ?? 0) + 1);
            });

            let latest: Hook | null = null;
            function Probe() {
              latest = useAttachments();
              return null;
            }
            const container = document.createElement('div');
            document.body.appendChild(container);
            const root: Root = createRoot(container);
            let mounted = true;
            const unmount = () => {
              if (!mounted) return;
              mounted = false;
              act(() => root.unmount());
            };
            try {
              act(() => root.render(createElement(Probe)));

              const real: Real = {
                current: () => {
                  if (!latest) throw new Error('hook not rendered');
                  return latest;
                },
                fileIds,
                urlsByFile,
                revoked,
                nextFile: () => {
                  const id = fileCounter++;
                  const file = new File(['x'], `image-${id}.png`, {
                    type: 'image/png',
                    lastModified: 1,
                  });
                  fileIds.set(file, id);
                  return file;
                },
              };
              const model: Model = { files: [], dragDepth: 0, removed: new Set() };
              fc.modelRun(() => ({ model, real }), cmds);

              unmount();
              for (const urls of urlsByFile.values()) {
                for (const url of urls) {
                  expect(revoked.get(url) ?? 0, `revocations of ${url} after unmount`).toBe(1);
                }
              }
            } finally {
              // Unmount while the URL spies are still installed, then tear down this attempt so
              // shrinking retries never leave earlier trees mounted.
              unmount();
              container.remove();
              createSpy.mockRestore();
              revokeSpy.mockRestore();
            }
          }
        ),
        interrupt
      );
    },
    timeout
  );
});
