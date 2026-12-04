/**
 * Model-based property test for the optimistic stage/unstage reducers.
 *
 * Law: for every starting state (a path may be on both sides, as a partially staged file is)
 * and every sequence of {stage paths, unstage paths, stage all, unstage all}, the reducers
 * agree with a model where each side is a map from path to change: staging moves exactly the
 * requested paths that are unstaged (replacing their staged entry), unstaging is symmetric,
 * and the all-variants move every path. In particular no path is ever lost or duplicated.
 *
 * Guards:
 * - 58655e7cae fix: prevent stale optimistic worktree selection updates (#2525): moving a
 *   requested path that was not on the source side dropped it from the target side.
 */
import type { GitChange } from '@emdash/core/runtimes/git/api';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  reduceStageAll,
  reduceStageFiles,
  reduceUnstageAll,
  reduceUnstageFiles,
  type CheckoutChangesState,
} from './checkout-changes-state';

type Model = { staged: Map<string, GitChange>; unstaged: Map<string, GitChange> };
type Real = { state: CheckoutChangesState };

const path = fc.constantFrom('a', 'b', 'c', 'dir/a', 'a b', 'ü.ts');
const change = (side: string) =>
  fc
    .record({
      path,
      status: fc.constantFrom<GitChange['status']>('added', 'modified', 'deleted'),
      additions: fc.nat(3),
      deletions: fc.nat(3),
    })
    .map((c) => ({ ...c, side }) as GitChange & { side: string });
const side = (name: string) =>
  fc.uniqueArray(change(name), { maxLength: 5, selector: (c) => c.path });

function check(model: Model, real: Real): void {
  for (const key of ['staged', 'unstaged'] as const) {
    const paths = real.state[key].map((c) => c.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(new Map(real.state[key].map((c) => [c.path, c]))).toEqual(model[key]);
  }
}

function move(model: Model, paths: readonly string[], from: keyof Model, to: keyof Model) {
  for (const p of paths) {
    const entry = model[from].get(p);
    if (!entry) continue;
    model[from].delete(p);
    model[to].set(p, entry);
  }
}

class Stage implements fc.Command<Model, Real> {
  constructor(readonly paths: string[]) {}
  check = () => true;
  run(model: Model, real: Real) {
    reduceStageFiles(real.state, { paths: this.paths });
    move(model, this.paths, 'unstaged', 'staged');
    check(model, real);
  }
  toString = () => `stage(${JSON.stringify(this.paths)})`;
}

class Unstage implements fc.Command<Model, Real> {
  constructor(readonly paths: string[]) {}
  check = () => true;
  run(model: Model, real: Real) {
    reduceUnstageFiles(real.state, { paths: this.paths });
    move(model, this.paths, 'staged', 'unstaged');
    check(model, real);
  }
  toString = () => `unstage(${JSON.stringify(this.paths)})`;
}

class StageAll implements fc.Command<Model, Real> {
  check = () => true;
  run(model: Model, real: Real) {
    reduceStageAll(real.state);
    move(model, [...model.unstaged.keys()], 'unstaged', 'staged');
    check(model, real);
  }
  toString = () => 'stageAll()';
}

class UnstageAll implements fc.Command<Model, Real> {
  check = () => true;
  run(model: Model, real: Real) {
    reduceUnstageAll(real.state);
    move(model, [...model.staged.keys()], 'staged', 'unstaged');
    check(model, real);
  }
  toString = () => 'unstageAll()';
}

const commands = [
  fc.array(path, { maxLength: 3 }).map((paths) => new Stage(paths)),
  fc.array(path, { maxLength: 3 }).map((paths) => new Unstage(paths)),
  fc.constant(new StageAll()),
  fc.constant(new UnstageAll()),
];

describe('checkout changes reducers', () => {
  it('agree with the path-map model for every operation sequence', () => {
    fc.assert(
      fc.property(
        side('staged'),
        side('unstaged'),
        fc.commands(commands, { maxCommands: 8 }),
        (staged, unstaged, cmds) => {
          const model: Model = {
            staged: new Map(staged.map((c) => [c.path, c])),
            unstaged: new Map(unstaged.map((c) => [c.path, c])),
          };
          const real: Real = { state: { staged: [...staged], unstaged: [...unstaged] } };
          fc.modelRun(() => ({ model, real }), cmds);
        }
      )
    );
  });
});
