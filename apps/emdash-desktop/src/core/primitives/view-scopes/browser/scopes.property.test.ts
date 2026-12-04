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

      type World = ReturnType<typeof createWorld>;
      /** The real side: the world with overlays, and the same navigation and focus without them. */
      type Real = { withOverlays: World; ambientOnly: World };
      type Model = {
        /** Current disposer of each open overlay. */
        open: Map<number, () => void>;
        /** Open overlays, most recently (re)activated last. */
        openOrder: number[];
        /** Disposers superseded by a reopen of the same overlay. */
        stale: Array<() => void>;
      };

      /**
       * Checked after every command. A stale disposer (from before a reopen) must not close the
       * overlay's newer activation: while any overlay is open, the most recently opened one is the
       * whole active path; once none is open, the path is the ambient one; under exactly one
       * overlay, palette discovery below the capture resolves like the ambient world does.
       */
      function checkAgainstModel(model: Readonly<Model>, real: Real): void {
        const expectedPath =
          model.openOrder.length > 0
            ? [`overlay${model.openOrder.at(-1)}`]
            : pathNames(real.ambientOnly.scopes);
        expect(pathNames(real.withOverlays.scopes)).toEqual(expectedPath);
        if (model.open.size === 1) {
          expect(probe(real.withOverlays.scopes, true, real.withOverlays.hits)).toBe(
            probe(real.ambientOnly.scopes, false, real.ambientOnly.hits)
          );
        }
      }

      const bothWorlds = (real: Real) => [real.withOverlays, real.ambientOnly];

      class NavigateCommand implements fc.Command<Model, Real> {
        constructor(readonly task: number) {}
        check = () => true;
        run(model: Model, real: Real): void {
          for (const world of bothWorlds(real)) world.scopes.activate(world.tasks[this.task]);
          checkAgainstModel(model, real);
        }
        toString = () => `navigate(task${this.task})`;
      }

      class FocusCommand implements fc.Command<Model, Real> {
        constructor(readonly target: number) {}
        check = () => true;
        run(model: Model, real: Real): void {
          for (const world of bothWorlds(real)) world.focusIn(`term${this.target}`);
          checkAgainstModel(model, real);
        }
        toString = () => `focus(term${this.target})`;
      }

      class DisposeFocusedCommand implements fc.Command<Model, Real> {
        constructor(readonly target: number) {}
        check = () => true;
        run(model: Model, real: Real): void {
          for (const world of bothWorlds(real)) {
            if (!world.terminals[this.target].isDisposed) world.terminals[this.target].dispose();
          }
          checkAgainstModel(model, real);
        }
        toString = () => `dispose(term${this.target})`;
      }

      class OpenOverlayCommand implements fc.Command<Model, Real> {
        constructor(readonly overlay: number) {}
        check = () => true;
        run(model: Model, real: Real): void {
          const previous = model.open.get(this.overlay);
          if (previous) model.stale.push(previous);
          without(model.openOrder, this.overlay).push(this.overlay);
          model.open.set(
            this.overlay,
            real.withOverlays.scopes.activateCapture(real.withOverlays.overlays[this.overlay])
          );
          checkAgainstModel(model, real);
        }
        toString = () => `open(overlay${this.overlay})`;
      }

      class FocusOverlayCommand implements fc.Command<Model, Real> {
        constructor(readonly overlay: number) {}
        check = () => true;
        run(model: Model, real: Real): void {
          // Also models a closing dialog that still receives focus during its exit.
          real.withOverlays.focusIn(`overlay${this.overlay}`);
          checkAgainstModel(model, real);
        }
        toString = () => `focusIn(overlay${this.overlay})`;
      }

      class CloseOverlayCommand implements fc.Command<Model, Real> {
        constructor(readonly overlay: number) {}
        check = (model: Readonly<Model>) => model.open.has(this.overlay);
        run(model: Model, real: Real): void {
          model.open.get(this.overlay)?.();
          model.open.delete(this.overlay);
          without(model.openOrder, this.overlay);
          checkAgainstModel(model, real);
        }
        toString = () => `close(overlay${this.overlay})`;
      }

      class StaleCloseCommand implements fc.Command<Model, Real> {
        constructor(readonly pick: number) {}
        check = (model: Readonly<Model>) => model.stale.length > 0;
        run(model: Model, real: Real): void {
          model.stale[this.pick % model.stale.length]();
          checkAgainstModel(model, real);
        }
        toString = () => `staleClose(${this.pick})`;
      }

      // Weighted toward reopening an open overlay and then calling its stale disposer, the case the
      // generation-bound disposer exists for.
      const commandArb: fc.Arbitrary<fc.Command<Model, Real>> = fc.oneof(
        { arbitrary: fc.nat({ max: 1 }).map((task) => new NavigateCommand(task)), weight: 1 },
        { arbitrary: fc.nat({ max: 3 }).map((target) => new FocusCommand(target)), weight: 2 },
        {
          arbitrary: fc.nat({ max: 1 }).map((overlay) => new OpenOverlayCommand(overlay)),
          weight: 4,
        },
        {
          arbitrary: fc.nat({ max: 1 }).map((overlay) => new FocusOverlayCommand(overlay)),
          weight: 2,
        },
        {
          arbitrary: fc.nat({ max: 1 }).map((overlay) => new CloseOverlayCommand(overlay)),
          weight: 2,
        },
        { arbitrary: fc.nat({ max: 3 }).map((pick) => new StaleCloseCommand(pick)), weight: 3 },
        {
          arbitrary: fc.nat({ max: 3 }).map((target) => new DisposeFocusedCommand(target)),
          weight: 1,
        }
      );

      fc.assert(
        fc.property(fc.commands([commandArb], { maxCommands: 25 }), (commands) => {
          const real: Real = { withOverlays: createWorld(1), ambientOnly: createWorld(2) };
          const model: Model = { open: new Map(), openOrder: [], stale: [] };
          try {
            fc.modelRun(() => ({ model, real }), commands);
            for (const close of model.open.values()) close();
            expect(pathNames(real.withOverlays.scopes)).toEqual(pathNames(real.ambientOnly.scopes));
          } finally {
            for (const world of bothWorlds(real)) world.scopes.dispose();
          }
        }),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    },
    timeout
  );
});
