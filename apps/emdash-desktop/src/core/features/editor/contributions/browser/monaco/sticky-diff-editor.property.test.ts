// @vitest-environment jsdom
// Law of the StickyDiffEditor's attached models and saved viewports, over any interleaving of
// side changes, sides becoming ready, and unmount/remount:
//
// 1. The editor only ever shows the models of the current side URIs: right after the sides
//    change it shows nothing until the new pair is attached.
// 2. Every diff viewport save is keyed by the URI pair attached at that moment, and unmounting
//    a component with an attached pair saves that pair's viewport.
//
// Guards:
// - 53d9a57e56 (law 1) switching the diff to another file kept showing the previous file until
//   the new models loaded
// - 0050a066fe (law 2) the unmount save never ran, because the side effect's cleanup ran after
//   editorBox was nulled
// The props-keyed save of 9e5864f7c1 is not reachable through committed renders (the side change
// clears the attachment first), so it is not claimed.
//
// Monaco and the facet binder are replaced by small fakes: the law is about which models the
// component attaches and which pair it saves under, not about Monaco rendering.
import fc from 'fast-check';
import { observable, runInAction } from 'mobx';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { OpenFileEntry } from '@core/features/editor/api/browser/open-file-store/open-file-store';
import { StickyDiffEditor, type DiffSideModel } from './sticky-diff-editor';

type FakeModel = { uri: string; disposed: boolean; isDisposed(): boolean; dispose(): void };
type ModelPair = { original: FakeModel; modified: FakeModel } | null;

function fakeModel(uri: string): FakeModel {
  const model: FakeModel = {
    uri,
    disposed: false,
    isDisposed: () => model.disposed,
    dispose: () => {
      model.disposed = true;
    },
  };
  return model;
}

class FakeDiffEditor {
  model: ModelPair = null;
  disposed = false;
  private readonly modifiedEditor = {
    addCommand: () => null,
    onDidContentSizeChange: () => ({ dispose() {} }),
    getContentHeight: () => 100,
    getOption: () => true,
    revealLineNearTop: () => {},
  };
  setModel(model: ModelPair) {
    if (this.disposed) throw new Error('setModel on a disposed editor');
    this.model = model;
  }
  getModel() {
    return this.model;
  }
  updateOptions() {}
  layout() {}
  onDidUpdateDiff() {
    return { dispose() {} };
  }
  getLineChanges() {
    return [];
  }
  getModifiedEditor() {
    return this.modifiedEditor;
  }
  dispose() {
    this.disposed = true;
    this.model = null;
  }
}

type SaveCall = { original: string; modified: string; attached: ModelPair; disposed: boolean };

const runtime = vi.hoisted(() => ({
  models: new Map<string, unknown>(),
  saves: [] as Array<unknown>,
  editors: [] as unknown[],
}));

vi.mock('@core/features/editor/browser/monaco/monaco-bootstrap', () => ({
  monacoBootstrap: {
    getMonaco: () => ({
      editor: {
        createDiffEditor: () => {
          const editor = new FakeDiffEditor();
          runtime.editors.push(editor);
          return editor;
        },
        createModel: () => fakeModel('inmemory://empty'),
        EditorOption: { readOnly: 0 },
        ScrollType: { Immediate: 1 },
      },
      KeyMod: { CtrlCmd: 1 },
      KeyCode: { KeyS: 2 },
    }),
    setTheme: () => {},
  },
}));
vi.mock('@core/features/editor/browser/monaco/install-monaco-facet-binder', () => ({
  installMonacoFacetBinder: () => ({
    modelFor: (uri: string) => runtime.models.get(uri) ?? null,
    saveDiffViewState: (original: string, modified: string, editor: FakeDiffEditor) => {
      runtime.saves.push({
        original,
        modified,
        attached: editor.getModel(),
        disposed: editor.disposed,
      } satisfies SaveCall);
    },
    restoreDiffViewState: () => false,
  }),
}));
vi.mock('@core/features/editor/browser/monaco/editorConfig', () => ({
  DIFF_EDITOR_BASE_OPTIONS: {},
}));
vi.mock('@core/features/editor/api/browser/open-file-store/open-file-store', () => ({
  openFileStore: { save: vi.fn(), reloadFromDisk: vi.fn() },
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ openModal: vi.fn() }));
vi.mock('@core/primitives/theme/browser', () => ({
  useTheme: () => ({ effectiveTheme: 'dark' }),
}));
vi.mock('@emdash/ui/react/primitives', () => ({ Spinner: () => null }));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

// Four side URIs; pairs share sides so a switch can change one side or both.
const URIS = ['a', 'b', 'c', 'd'].map((name) => `facet://repo/${name}.ts`);
const PAIRS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [0, 2],
  [3, 1],
  [2, 3],
];

type World = {
  ready: ReturnType<typeof observable.map<string, boolean>>;
  sides: Map<string, DiffSideModel>;
};

function createWorld(): World {
  const ready = observable.map<string, boolean>();
  const sides = new Map<string, DiffSideModel>();
  for (const uri of URIS) {
    const handle = {} as never;
    const entry = {
      key: uri,
      uri,
      status: { kind: 'ready' },
      dirty: false,
      conflicted: false,
      saving: false,
      readOnly: true,
      handleFor: () => (ready.get(uri) ? handle : undefined),
      gitStatus: () => (ready.get(uri) ? { kind: 'ready' } : { kind: 'loading' }),
    } as unknown as OpenFileEntry;
    sides.set(uri, { kind: 'facet', entry, facet: { kind: 'git', ref: { kind: 'head' } }, uri });
  }
  return { ready, sides };
}

type Model = { pair: number | null; mounted: boolean; ready: Set<string> };
type Real = {
  world: World;
  container: HTMLElement;
  root: Root | null;
  pair: number | null;
};

function pairUris(pair: number): { original: string; modified: string } {
  const [original, modified] = PAIRS[pair]!;
  return { original: URIS[original]!, modified: URIS[modified]! };
}

function currentEditor(): FakeDiffEditor | undefined {
  const editor = runtime.editors.at(-1) as FakeDiffEditor | undefined;
  return editor && !editor.disposed ? editor : undefined;
}

function render(real: Real) {
  const uris = real.pair === null ? null : pairUris(real.pair);
  const props = {
    original: uris ? real.world.sides.get(uris.original)! : null,
    modified: uris ? real.world.sides.get(uris.modified)! : null,
    filePath: 'file.ts',
    diffStyle: 'split' as const,
    revealFirstChange: false,
  };
  act(() => {
    real.root ??= createRoot(real.container);
    real.root.render(createElement(StickyDiffEditor, props));
  });
}

function attachedUris(editor: FakeDiffEditor | undefined) {
  const model = editor?.getModel();
  return model ? { original: model.original.uri, modified: model.modified.uri } : null;
}

/** Law 1, checked after every command, plus "attached once both sides are ready". */
function checkAttached(model: Model) {
  const editor = currentEditor();
  if (!model.mounted) {
    expect(editor).toBeUndefined();
    return;
  }
  const attached = attachedUris(editor);
  if (model.pair === null) {
    expect(attached).toBeNull();
    return;
  }
  const expected = pairUris(model.pair);
  if (attached !== null) expect(attached).toEqual(expected);
  if (model.ready.has(expected.original) && model.ready.has(expected.modified)) {
    expect(attached).toEqual(expected);
  }
}

/** Law 2: every save names the pair the editor showed when the save ran. */
function checkSaves() {
  for (const save of runtime.saves as SaveCall[]) {
    expect(save.disposed).toBe(false);
    expect({ original: save.original, modified: save.modified }).toEqual({
      original: save.attached?.original.uri,
      modified: save.attached?.modified.uri,
    });
  }
}

class SetSides implements fc.Command<Model, Real> {
  constructor(readonly pair: number | null) {}
  check = (model: Readonly<Model>) => model.mounted && model.pair !== this.pair;
  run(model: Model, real: Real) {
    model.pair = this.pair;
    real.pair = this.pair;
    render(real);
    checkAttached(model);
    checkSaves();
  }
  toString = () => `SetSides(${this.pair === null ? 'null' : PAIRS[this.pair]!.join('/')})`;
}

class MakeReady implements fc.Command<Model, Real> {
  constructor(readonly side: number) {}
  check = (model: Readonly<Model>) => !model.ready.has(URIS[this.side]!);
  run(model: Model, real: Real) {
    const uri = URIS[this.side]!;
    model.ready.add(uri);
    act(() => {
      runInAction(() => real.world.ready.set(uri, true));
    });
    checkAttached(model);
    checkSaves();
  }
  toString = () => `MakeReady(${this.side})`;
}

class Unmount implements fc.Command<Model, Real> {
  check = (model: Readonly<Model>) => model.mounted;
  run(model: Model, real: Real) {
    const shown = attachedUris(currentEditor());
    const savesBefore = runtime.saves.length;
    act(() => real.root?.unmount());
    real.root = null;
    model.mounted = false;
    checkAttached(model);
    checkSaves();
    if (shown) {
      const unmountSaves = (runtime.saves as SaveCall[]).slice(savesBefore);
      expect(unmountSaves.map(({ original, modified }) => ({ original, modified }))).toContainEqual(
        shown
      );
    }
  }
  toString = () => 'Unmount';
}

class Mount implements fc.Command<Model, Real> {
  check = (model: Readonly<Model>) => !model.mounted;
  run(model: Model, real: Real) {
    model.mounted = true;
    render(real);
    checkAttached(model);
    checkSaves();
  }
  toString = () => 'Mount';
}

const pairArb = fc.option(fc.integer({ min: 0, max: PAIRS.length - 1 }), { freq: 6 });
const commands = fc.commands(
  [
    pairArb.map((pair) => new SetSides(pair)),
    pairArb.map((pair) => new SetSides(pair)),
    fc.integer({ min: 0, max: URIS.length - 1 }).map((side) => new MakeReady(side)),
    fc.constant(new Unmount()),
    fc.constant(new Mount()),
  ],
  { maxCommands: 16 }
);

const roots: Real[] = [];
afterEach(() => {
  for (const real of roots.splice(0)) act(() => real.root?.unmount());
});

describe('StickyDiffEditor properties', () => {
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

  it('shows only the current pair and saves viewports under the attached pair', { timeout }, () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: PAIRS.length - 1 }),
        fc.subarray([0, 1, 2, 3]),
        commands,
        (initialPair, initiallyReady, cmds) => {
          runtime.models.clear();
          runtime.saves.length = 0;
          runtime.editors.length = 0;
          for (const uri of URIS) runtime.models.set(uri, fakeModel(uri));
          const world = createWorld();
          for (const side of initiallyReady) world.ready.set(URIS[side]!, true);
          const real: Real = {
            world,
            container: document.createElement('div'),
            root: null,
            pair: initialPair,
          };
          roots.push(real);
          render(real);
          const model: Model = {
            pair: initialPair,
            mounted: true,
            ready: new Set(initiallyReady.map((side) => URIS[side]!)),
          };
          checkAttached(model);
          fc.modelRun(() => ({ model, real }), cmds);
          act(() => real.root?.unmount());
          real.root = null;
        }
      ),
      { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
    );
  });
});
