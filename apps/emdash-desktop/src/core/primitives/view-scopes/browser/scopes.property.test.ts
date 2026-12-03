// Laws: for every scope tree, focused node and attach order, the active path is the focused scope
// and its ancestors, even when the content was focused before its scope roots attached. For every
// interleaving of navigation, focus and overlay open/reopen/focus/close (including closes out of
// order and stale disposers from before a reopen), the most recently opened open overlay is active
// while any is open; once none is open the active path equals that of the same navigation and focus
// without overlays; and palette discovery under one overlay resolves against that ambient path.
//
// Guards: db806d36c4 (#3392) scopes attached around already-focused content become active
// Guards: b46b03bcf8 (#3017) preserve context across overlays: two parts of the fix, (a) focus
//   events inside a capturing scope do not replace the ambient focus scope, and (b) a capture's
//   disposer is generation-bound, so a stale one cannot close a newer activation
import fc from 'fast-check';
import { JSDOM } from 'jsdom';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCommand } from '@core/primitives/commands/api';
import { defineViewScope } from '@core/primitives/view-scopes/api';
import { ViewScopes, type ViewScopeInstance } from './scopes';

const probeCommand = defineCommand({ id: 'test.probe', title: 'Probe', category: 'Test' });

const logicalScope = defineViewScope({
  id: 'test.logical',
  params: z.object({ name: z.string() }),
  commands: [probeCommand],
  activation: 'logical',
  key: ({ name }) => name,
});
const focusScope = defineViewScope({
  id: 'test.focus',
  params: z.object({ name: z.string() }),
  commands: [probeCommand],
  activation: 'focus',
  key: ({ name }) => name,
});
const overlayScope = defineViewScope({
  id: 'test.overlay',
  params: z.object({ name: z.string() }),
  commands: [],
  activation: 'focus',
  traits: ['capturing'],
  key: ({ name }) => name,
});

function nameOf(handle: { ref: { params: unknown } }): string {
  return (handle.ref.params as { name: string }).name;
}

// Scales with the run count (FC_NUM_RUNS); see "Property Tests" in agents/workflows/testing.md.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

// JSDOM windows are expensive; each property reuses its windows and resets their bodies.
const sharedDoms = [new JSDOM(''), new JSDOM(''), new JSDOM('')];
afterAll(() => {
  for (const dom of sharedDoms) dom.window.close();
});

function freshDom(index: number, html: string): JSDOM {
  const dom = sharedDoms[index];
  (dom.window.document.activeElement as HTMLElement | null)?.blur();
  dom.window.document.body.innerHTML = html;
  return dom;
}

/** Removes `item` from `list` in place, if present, and returns the list. */
function without<T>(list: T[], item: T): T[] {
  const index = list.indexOf(item);
  if (index >= 0) list.splice(index, 1);
  return list;
}

function pathNames(scopes: ViewScopes): string[] {
  return scopes.activePath.map(nameOf);
}

/** Which scope's binding a palette run executes, if any. */
function probe(scopes: ViewScopes, belowActiveCapture: boolean, hits: string[]): string {
  hits.length = 0;
  void scopes.getActiveCommand(probeCommand, { belowActiveCapture })?.execute(undefined);
  return hits[0] ?? '<none>';
}

// ── Law 1: content focused before its scope roots attach ─────────────────────

/** Random scope tree: node 0 is the logical root; parent[i] < i. */
const treeArb = fc.integer({ min: 2, max: 6 }).chain((size) =>
  fc.record({
    parents: fc.tuple(
      ...Array.from({ length: size - 1 }, (_, i) => fc.integer({ min: 0, max: i }))
    ),
    focused: fc.integer({ min: 0, max: size - 1 }),
    attachOrder: fc.shuffledSubarray(
      Array.from({ length: size }, (_, i) => i),
      { minLength: size, maxLength: size }
    ),
  })
);

describe('view scope laws', () => {
  it(
    'for every scope tree, focused node and attach order, the active path is the focused scope and its ancestors',
    () => {
      fc.assert(
        fc.property(treeArb, ({ parents, focused, attachOrder }) => {
          const size = parents.length + 1;
          const parentOf = (i: number) => (i === 0 ? -1 : parents[i - 1]);
          const dom = freshDom(0, '<div id="host"></div>');
          const document = dom.window.document;
          const elements: HTMLElement[] = [];
          for (let i = 0; i < size; i++) {
            const element = document.createElement('div');
            element.id = `n${i}`;
            (i === 0 ? document.getElementById('host')! : elements[parentOf(i)]).append(element);
            elements.push(element);
          }
          const input = document.createElement('textarea');
          elements[focused].append(input);

          const scopes = new ViewScopes(document);
          try {
            const instances: ViewScopeInstance[] = [];
            for (let i = 0; i < size; i++) {
              const name = `n${i}`;
              const def = i === 0 ? logicalScope({ name }) : focusScope({ name });
              instances.push(
                scopes.instantiate(def, {
                  parent: i === 0 ? undefined : instances[parentOf(i)],
                  impl: { 'test.probe': () => ({ execute: () => {} }) },
                })
              );
            }
            scopes.activate(instances[0]);
            // Content autofocuses before React attaches the scope roots.
            input.focus();
            for (const i of attachOrder) instances[i].attachRef(elements[i]);

            const expected: string[] = [];
            for (let i = focused; i !== -1; i = parentOf(i)) expected.push(`n${i}`);
            expect(document.activeElement).toBe(input);
            expect(pathNames(scopes)).toEqual(expected);
          } finally {
            scopes.dispose();
          }
        }),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    },
    timeout
  );

  // ── Law 2: overlays are transparent to the ambient context ─────────────────

  it(
    'for every interleaving of navigation, focus and overlay open/reopen/focus/close/stale close, the newest open overlay is active while any is open, once none is open the active path equals that of the same navigation and focus without overlays, and palette discovery under one overlay resolves against it',
    () => {
      type Op =
        | { kind: 'navigate'; task: number }
        | { kind: 'focus'; target: number }
        | { kind: 'openOverlay'; overlay: number }
        | { kind: 'focusOverlay'; overlay: number }
        | { kind: 'closeOverlay'; overlay: number }
        | { kind: 'staleClose'; pick: number }
        | { kind: 'disposeFocused'; target: number };
      // Weighted toward reopening an open overlay and then calling its stale disposer, the case the
      // generation-bound disposer exists for.
      const opArb: fc.Arbitrary<Op> = fc.oneof(
        {
          arbitrary: fc.nat({ max: 1 }).map((task) => ({ kind: 'navigate' as const, task })),
          weight: 1,
        },
        {
          arbitrary: fc.nat({ max: 3 }).map((target) => ({ kind: 'focus' as const, target })),
          weight: 2,
        },
        {
          arbitrary: fc
            .nat({ max: 1 })
            .map((overlay) => ({ kind: 'openOverlay' as const, overlay })),
          weight: 4,
        },
        {
          arbitrary: fc
            .nat({ max: 1 })
            .map((overlay) => ({ kind: 'focusOverlay' as const, overlay })),
          weight: 2,
        },
        {
          arbitrary: fc
            .nat({ max: 1 })
            .map((overlay) => ({ kind: 'closeOverlay' as const, overlay })),
          weight: 2,
        },
        {
          arbitrary: fc.nat({ max: 3 }).map((pick) => ({ kind: 'staleClose' as const, pick })),
          weight: 3,
        },
        {
          arbitrary: fc
            .nat({ max: 3 })
            .map((target) => ({ kind: 'disposeFocused' as const, target })),
          weight: 1,
        }
      );

      /** window > task0 > {term0, term1}; window > task1 > {term2, term3}; overlays are parentless. */
      function createWorld(domIndex: number) {
        const dom = freshDom(
          domIndex,
          '<div id="task0"><div id="term0"></div><div id="term1"></div></div>' +
            '<div id="task1"><div id="term2"></div><div id="term3"></div></div>' +
            '<div id="overlay0"></div><div id="overlay1"></div>'
        );
        const document = dom.window.document;
        const scopes = new ViewScopes(document);
        const hits: string[] = [];
        const impl = (name: string) => ({
          'test.probe': () => ({ execute: () => void hits.push(name) }),
        });
        const window = scopes.instantiate(logicalScope({ name: 'window' }), {
          impl: impl('window'),
        });
        const tasks = [0, 1].map((i) => {
          const task = scopes.instantiate(logicalScope({ name: `task${i}` }), {
            parent: window,
            impl: impl(`task${i}`),
          });
          task.attachRef(document.getElementById(`task${i}`));
          return task;
        });
        const terminals = [0, 1, 2, 3].map((i) => {
          const terminal = scopes.instantiate(focusScope({ name: `term${i}` }), {
            parent: tasks[i < 2 ? 0 : 1],
            impl: impl(`term${i}`),
          });
          terminal.attachRef(document.getElementById(`term${i}`));
          return terminal;
        });
        const overlays = [0, 1].map((i) => {
          const overlay = scopes.instantiate(overlayScope({ name: `overlay${i}` }), { impl: {} });
          overlay.attachRef(document.getElementById(`overlay${i}`));
          return overlay;
        });
        scopes.activate(tasks[0]);
        const focusIn = (id: string) =>
          document
            .getElementById(id)
            ?.dispatchEvent(new dom.window.FocusEvent('focusin', { bubbles: true }));
        return { dom, scopes, hits, tasks, terminals, overlays, focusIn };
      }

      fc.assert(
        fc.property(fc.array(opArb, { maxLength: 25 }), (ops) => {
          const withOverlays = createWorld(1);
          const ambientOnly = createWorld(2);
          const open = new Map<number, () => void>();
          /** Open overlays, most recently (re)activated last. */
          const openOrder: number[] = [];
          const stale: Array<() => void> = [];
          try {
            for (const op of ops) {
              switch (op.kind) {
                case 'navigate':
                  for (const world of [withOverlays, ambientOnly]) {
                    world.scopes.activate(world.tasks[op.task]);
                  }
                  break;
                case 'focus':
                  for (const world of [withOverlays, ambientOnly])
                    world.focusIn(`term${op.target}`);
                  break;
                case 'disposeFocused':
                  for (const world of [withOverlays, ambientOnly]) {
                    if (!world.terminals[op.target].isDisposed)
                      world.terminals[op.target].dispose();
                  }
                  break;
                case 'openOverlay': {
                  const previous = open.get(op.overlay);
                  if (previous) stale.push(previous);
                  without(openOrder, op.overlay).push(op.overlay);
                  open.set(
                    op.overlay,
                    withOverlays.scopes.activateCapture(withOverlays.overlays[op.overlay])
                  );
                  break;
                }
                case 'focusOverlay':
                  // Also models a closing dialog that still receives focus during its exit.
                  withOverlays.focusIn(`overlay${op.overlay}`);
                  break;
                case 'closeOverlay':
                  open.get(op.overlay)?.();
                  open.delete(op.overlay);
                  without(openOrder, op.overlay);
                  break;
                case 'staleClose':
                  if (stale.length > 0) stale[op.pick % stale.length]();
                  break;
              }
              // A stale disposer (from before a reopen) must not close the overlay's newer
              // activation: while any overlay is open, the most recently opened one is active.
              if (openOrder.length > 0) {
                expect(pathNames(withOverlays.scopes)).toEqual([`overlay${openOrder.at(-1)}`]);
              }
              if (open.size === 0) {
                expect(pathNames(withOverlays.scopes)).toEqual(pathNames(ambientOnly.scopes));
              } else if (open.size === 1) {
                expect(probe(withOverlays.scopes, true, withOverlays.hits)).toBe(
                  probe(ambientOnly.scopes, false, ambientOnly.hits)
                );
              }
            }
            for (const close of open.values()) close();
            expect(pathNames(withOverlays.scopes)).toEqual(pathNames(ambientOnly.scopes));
          } finally {
            for (const world of [withOverlays, ambientOnly]) world.scopes.dispose();
          }
        }),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    },
    timeout
  );
});
