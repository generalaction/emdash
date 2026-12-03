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
  urls: string[];
  dragDepth: number;
  /** Preview URLs whose attachment was removed or reset: each must be revoked exactly once. */
  removed: Set<string>;
}

interface Real {
  current: () => Hook;
  created: string[];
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
  expect(hook.attachments.map((a) => a.previewUrl)).toEqual(model.urls);
  expect(hook.isDraggingOver).toBe(model.dragDepth > 0);
  for (const url of real.created) {
    const times = real.revoked.get(url) ?? 0;
    expect(times, `revocations of ${url}`).toBe(model.removed.has(url) ? 1 : 0);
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
          const before = real.created.length;
          // addFiles is reached through the picker input change handler.
          hook.handleFileInputChange({
            target: { files, value: 'x' },
          } as unknown as React.ChangeEvent<HTMLInputElement>);
          model.urls.push(...real.created.slice(before));
        } else if (op.kind === 'remove') {
          hook.removeAttachment(op.index);
          const [url] = model.urls.splice(op.index, 1);
          if (url) model.removed.add(url);
        } else {
          hook.reset();
          for (const url of model.urls) model.removed.add(url);
          model.urls = [];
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

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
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
            const created: string[] = [];
            const revoked = new Map<string, number>();
            vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
              const url = `blob:preview-${urlCounter++}`;
              created.push(url);
              return url;
            });
            vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
              revoked.set(url, (revoked.get(url) ?? 0) + 1);
            });

            let latest: Hook | null = null;
            function Probe() {
              latest = useAttachments();
              return null;
            }
            container = document.createElement('div');
            document.body.appendChild(container);
            root = createRoot(container);
            act(() => root?.render(createElement(Probe)));

            const real: Real = {
              current: () => {
                if (!latest) throw new Error('hook not rendered');
                return latest;
              },
              created,
              revoked,
              nextFile: () =>
                new File(['x'], `image-${fileCounter++}.png`, {
                  type: 'image/png',
                  lastModified: 1,
                }),
            };
            const model: Model = { urls: [], dragDepth: 0, removed: new Set() };
            fc.modelRun(() => ({ model, real }), cmds);

            act(() => root?.unmount());
            root = null;
            container.remove();
            container = null;
            for (const url of created) {
              expect(revoked.get(url) ?? 0, `revocations of ${url} after unmount`).toBe(1);
            }
            vi.restoreAllMocks();
          }
        ),
        interrupt
      );
    },
    timeout
  );
});
