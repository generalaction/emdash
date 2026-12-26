// @vitest-environment jsdom

import fc from 'fast-check';
import { act, createContext, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModalHostContext, type ModalHostController } from '@core/primitives/modals/react';
import type * as ModalStoreModule from '@core/primitives/modals/react/modal-store';
import { ModalStore } from '@core/primitives/modals/react/modal-store';
import { ModalRenderer } from './modal-renderer';

// Laws for the modal renderer, driven through the open-change callbacks it hands to the dialog
// primitive (replaced here by recorders):
//
// 1. Window-blur guard. For a modal that opts into ignoreOutsidePressAfterWindowBlur, the first
//    outside press after the window lost focus *while that modal was on top* does not close it
//    (it was the click that brought the app back); any later outside press does. A pointer-down
//    inside the modal clears the guard. Modals without the option close on every outside press,
//    and a blur never arms the guard of a modal that is not on top.
// 2. Initial focus. When a modal opens, initial focus goes to its [data-autofocus] element if it
//    has one, and otherwise to the primitive's default.
//
// Guards:
// - 618067f634 (PR#2794): switching away from the app and clicking back closed the create-task
//   modal as an outside press, losing the draft.
// - 4df6270d08 (PR#2794): the blur handler read a stale modal config (captured when the effect
//   last ran), so it armed or skipped the guard for the wrong modal. Its `activeEntryRef` was
//   later replaced (7c50c044a2) by a per-dialog handler that re-subscribes on `isTop` and the
//   flag; the guarded part is that the handler sees the current `isTop`, not the one at mount.
// - f175fc92de (PR#1896): modal fields marked to autofocus did not receive initial focus.

type OpenChangeDetails = { reason: string };
type RootProps = {
  open: boolean;
  onOpenChange: (open: boolean, details: OpenChangeDetails) => void;
  onOpenChangeComplete: (open: boolean) => void;
};
type PopupProps = { initialFocus: () => HTMLElement | boolean; onPointerDownCapture: () => void };

const h = vi.hoisted(() => ({
  store: null as unknown,
  handles: new Map<
    string,
    {
      root: RootProps;
      popup: PopupProps;
      element: HTMLElement | null;
      controller?: ModalHostController;
    }
  >(),
}));

const RootContext = createContext<RootProps | null>(null);
const PopupContext = createContext<{ props: PopupProps; element: () => HTMLElement | null } | null>(
  null
);

vi.mock('@core/primitives/modals/react/modal-store', async (importOriginal) => {
  const actual = await importOriginal<typeof ModalStoreModule>();
  return {
    ModalStore: actual.ModalStore,
    get modalStore() {
      return h.store;
    },
  };
});
vi.mock('@emdash/ui/react/primitives', () => ({
  Dialog: {
    Root: (props: RootProps & { children: React.ReactNode }) =>
      createElement(RootContext.Provider, { value: props }, props.children),
    Portal: ({ children }: { children: React.ReactNode }) => children,
    Overlay: () => null,
  },
}));
vi.mock('@base-ui/react/dialog', async () => {
  const { forwardRef, useRef } = await import('react');
  return {
    Dialog: {
      Popup: forwardRef(function Popup(
        props: PopupProps & { children: React.ReactNode },
        ref: React.ForwardedRef<HTMLDivElement>
      ) {
        const element = useRef<HTMLDivElement | null>(null);
        return createElement(
          'div',
          {
            ref: (node: HTMLDivElement | null) => {
              element.current = node;
              if (typeof ref === 'function') ref(node);
            },
          },
          createElement(
            PopupContext.Provider,
            { value: { props, element: () => element.current } },
            props.children
          )
        );
      }),
    },
  };
});
vi.mock('@core/manifests/browser/modal-catalog', async () => {
  const { useContext: use } = await import('react');
  function ProbeModal({ tag, autofocus }: { tag: string; autofocus: string | null }) {
    const rootProps = use(RootContext);
    const popup = use(PopupContext);
    const controller = use(ModalHostContext)?.controller;
    if (rootProps && popup) {
      h.handles.set(tag, {
        root: rootProps,
        popup: popup.props,
        element: popup.element(),
        controller,
      });
    }
    return createElement(
      'form',
      null,
      ...['a', 'b', 'c'].map((name) =>
        createElement('input', {
          key: name,
          name,
          'data-autofocus': autofocus === name ? '' : undefined,
        })
      )
    );
  }
  return {
    modalCatalog: {
      byId: (id: string) =>
        id === 'guarded'
          ? { component: ProbeModal, ignoreOutsidePressAfterWindowBlur: true }
          : id === 'plain'
            ? { component: ProbeModal }
            : undefined,
    },
  };
});
vi.mock('@core/features/workbench/contributions/scopes', () => ({ modalScope: () => ({}) }));
vi.mock('@core/primitives/keybindings/browser', () => ({ confirmRegistry: { current: null } }));
vi.mock('@core/primitives/view-scopes/api', () => ({
  disabled: (reason: string) => ({ kind: 'disabled', reason }),
  enabled: { kind: 'enabled' },
  hidden: { kind: 'hidden' },
}));
vi.mock('@core/primitives/view-scopes/browser', () => ({
  scopes: { activateCapture: () => () => {} },
}));
vi.mock('@core/primitives/view-scopes/react', () => ({
  useViewScope: () => ({ attachRef: () => {}, instance: null }),
  ViewScopeInstanceProvider: ({ children }: { children: React.ReactNode }) => children,
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(createElement(ModalRenderer)));
}

function unmount() {
  if (root) act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.store = new ModalStore();
  h.handles.clear();
});

afterEach(unmount);

// ── Law 1: window-blur guard ───────────────────────────────────────────────────────────────

type ModalModel = { tag: string; guarded: boolean; armed: boolean }[];
type Real = { store: ModalStore; nextTag: () => string };

function topHandle(model: ModalModel) {
  const top = model[model.length - 1];
  const handle = h.handles.get(top.tag);
  if (!handle) throw new Error(`modal ${top.tag} not rendered`);
  return { top, handle };
}

const tagOf = (entry: { args: Record<string, unknown> }) => (entry.args as { tag: string }).tag;

function expectStack(model: ModalModel, real: Real) {
  // Base UI reports the end of each close animation; the renderer then drops the entry.
  for (const entry of real.store.stack.filter((e) => e.closing)) {
    act(() => h.handles.get(tagOf(entry))?.root.onOpenChangeComplete(false));
    h.handles.delete(tagOf(entry));
  }
  expect(real.store.stack.map(tagOf)).toEqual(model.map((m) => m.tag));
}

class OpenModal implements fc.Command<ModalModel, Real> {
  constructor(readonly guarded: boolean) {}
  check(model: ModalModel) {
    return model.length < 4;
  }
  run(model: ModalModel, real: Real) {
    const tag = real.nextTag();
    act(() => {
      void real.store.open(this.guarded ? 'guarded' : 'plain', { tag, autofocus: null });
    });
    model.push({ tag, guarded: this.guarded, armed: false });
    expectStack(model, real);
  }
  toString() {
    return `open(${this.guarded ? 'guarded' : 'plain'})`;
  }
}

class WindowBlur implements fc.Command<ModalModel, Real> {
  check() {
    return true;
  }
  run(model: ModalModel, real: Real) {
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    const top = model[model.length - 1];
    if (top?.guarded) top.armed = true;
    expectStack(model, real);
  }
  toString() {
    return 'windowBlur';
  }
}

class OutsidePress implements fc.Command<ModalModel, Real> {
  check(model: ModalModel) {
    return model.length > 0;
  }
  run(model: ModalModel, real: Real) {
    const { top, handle } = topHandle(model);
    act(() => handle.root.onOpenChange(false, { reason: 'outside-press' }));
    if (top.guarded && top.armed) {
      top.armed = false;
    } else {
      model.pop();
    }
    expectStack(model, real);
  }
  toString() {
    return 'outsidePress';
  }
}

class InsidePointerDown implements fc.Command<ModalModel, Real> {
  check(model: ModalModel) {
    return model.length > 0;
  }
  run(model: ModalModel, real: Real) {
    const { top, handle } = topHandle(model);
    act(() => handle.popup.onPointerDownCapture());
    top.armed = false;
    expectStack(model, real);
  }
  toString() {
    return 'insidePointerDown';
  }
}

class CompleteTop implements fc.Command<ModalModel, Real> {
  check(model: ModalModel) {
    return model.length > 0;
  }
  run(model: ModalModel, real: Real) {
    const top = model.pop();
    if (!top) return;
    const entry = real.store.stack.find((e) => tagOf(e) === top.tag);
    act(() => entry && real.store.completeEntry(entry.key, undefined));
    expectStack(model, real);
  }
  toString() {
    return 'completeTop';
  }
}

// Each run mounts React trees; at high run counts this exceeds Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = {
  interruptAfterTimeLimit: Math.floor(timeout * 0.8),
  markInterruptAsFailure: true,
};

describe('ModalRenderer', () => {
  it(
    'ignores only the first outside press after a blur, for the modal that was on top',
    () => {
      fc.assert(
        fc.property(
          // Each run starts with one to three stacked modals so that the interesting histories
          // (blur, close the top modal, press outside the one beneath) are only a few commands away.
          fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }),
          // Blurs and outside presses are listed more than once to weight them.
          fc.commands(
            [
              fc.boolean().map((guarded) => new OpenModal(guarded)),
              fc.constant(new WindowBlur()),
              fc.constant(new WindowBlur()),
              fc.constant(new OutsidePress()),
              fc.constant(new OutsidePress()),
              fc.constant(new OutsidePress()),
              fc.constant(new CompleteTop()),
              fc.constant(new InsidePointerDown()),
            ],
            { maxCommands: 10, size: 'max' }
          ),
          (initial, cmds) => {
            h.store = new ModalStore();
            h.handles.clear();
            mount();
            let n = 0;
            const real: Real = { store: h.store as ModalStore, nextTag: () => `m${n++}` };
            try {
              const model: ModalModel = [];
              for (const guarded of initial) new OpenModal(guarded).run(model, real);
              fc.modelRun(() => ({ model, real }), cmds);
            } finally {
              unmount();
            }
          }
        ),
        interrupt
      );
    },
    timeout
  );

  it('ignores an outside press only while the modal holds its close guard', () => {
    const store = h.store as ModalStore;
    mount();
    act(() => void store.open('plain', { tag: 'busy', autofocus: null }));
    const setCloseGuard = (active: boolean) =>
      act(() => h.handles.get('busy')?.controller?.setCloseGuard(active));
    const pressOutside = () =>
      act(() => h.handles.get('busy')?.root.onOpenChange(false, { reason: 'outside-press' }));

    setCloseGuard(true);
    pressOutside();
    expect(store.topEntry?.closing).toBe(false);

    setCloseGuard(false);
    pressOutside();
    expect(store.topEntry?.closing).toBe(true);
  });

  // ── Law 2: initial focus ─────────────────────────────────────────────────────────────────

  it(
    'gives initial focus to the [data-autofocus] element, else the default',
    () => {
      fc.assert(
        fc.property(fc.constantFrom(null, 'a', 'b', 'c'), fc.boolean(), (autofocus, guarded) => {
          h.store = new ModalStore();
          h.handles.clear();
          mount();
          try {
            act(() => {
              void (h.store as ModalStore).open(guarded ? 'guarded' : 'plain', {
                tag: 'focus',
                autofocus,
              });
            });
            const handle = h.handles.get('focus');
            expect(handle?.popup.initialFocus, 'initialFocus handed to the popup').toBeTypeOf(
              'function'
            );
            const result = handle?.popup.initialFocus();
            if (autofocus === null) {
              expect(result).toBe(true);
            } else {
              expect(result).toBeInstanceOf(HTMLInputElement);
              expect((result as HTMLInputElement).name).toBe(autofocus);
            }
          } finally {
            unmount();
          }
        }),
        interrupt
      );
    },
    timeout
  );
});
