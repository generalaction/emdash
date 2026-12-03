/**
 * Property: a subagent's row is found where it was actually created.
 *
 * Model-based (`fc.commands`): two running child sessions launch nested subagents through an
 * Agent tool call and announce them as child sessions, in any order. A small model tracks which
 * parent transcript holds a row for each child (an announcement creates or updates one unless
 * that parent launched the child through a tool call) and which parent created the first row.
 * After every command, each parent's row and `SubagentTranscripts.row(root, id)` must match the
 * model: the lookup returns the first creator's row, or null when no transcript holds one.
 *
 * Guards (shown to fail when the defect is put back):
 * - 08e6c3c09f (#3552) a suppressed, Agent-launched announcement claimed the child's parentage,
 *   so a later real row under another parent could not be found
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { AcpTranscriptParser } from './parser';
import { SubagentTranscripts } from './subagent-transcripts';

const PARENTS = ['A', 'B'] as const;
const CHILDREN = ['X', 'Y'] as const;
type Parent = (typeof PARENTS)[number];
type Child = (typeof CHILDREN)[number];

/**
 * The model: which parent transcripts hold a row for each child, with the title of the last
 * announcement that reached the row, and which parent created the first row. An announcement
 * creates or updates a row unless that parent already launched the child through an Agent tool
 * call (the launch call stands for the child there).
 */
type Model = {
  launched: Set<string>;
  rows: Map<string, string>; // `${parent}/${child}` → title
  firstCreator: Map<Child, Parent>;
  step: number;
};

type Real = { root: AcpTranscriptParser; transcripts: SubagentTranscripts };

function compare(model: Model, real: Real, trail: string): void {
  for (const child of CHILDREN) {
    for (const parent of PARENTS) {
      const row = real.transcripts.get(parent)!.subagentRow(child);
      expect(row?.title ?? null, `${parent}/${child}: ${trail}`).toBe(
        model.rows.get(`${parent}/${child}`) ?? null
      );
    }
    const creator = model.firstCreator.get(child);
    const found = real.transcripts.row(real.root, child);
    expect(found?.title ?? null, `row(${child}): ${trail}`).toBe(
      creator ? model.rows.get(`${creator}/${child}`)! : null
    );
  }
}

const trails = new WeakMap<Model, string[]>();

class Launch implements fc.Command<Model, Real> {
  constructor(
    readonly parent: Parent,
    readonly child: Child
  ) {}
  check(): boolean {
    return true;
  }
  run(model: Model, real: Real): void {
    model.step += 1;
    real.transcripts.push(this.parent, {
      kind: 'subagent',
      toolCallId: `agent-${this.parent}-${this.child}-${model.step}`,
      title: 'Explore',
      status: 'in_progress',
      parentToolCallId: null,
      agentId: this.child,
    });
    model.launched.add(`${this.parent}/${this.child}`);
    const trail = [...(trails.get(model) ?? []), this.toString()];
    trails.set(model, trail);
    compare(model, real, trail.join(' → '));
  }
  toString(): string {
    return `launch(${this.parent},${this.child})`;
  }
}

class Announce implements fc.Command<Model, Real> {
  constructor(
    readonly parent: Parent,
    readonly child: Child
  ) {}
  check(): boolean {
    return true;
  }
  run(model: Model, real: Real): void {
    model.step += 1;
    const title = `${this.child} under ${this.parent} #${model.step}`;
    real.transcripts.push(this.parent, {
      kind: 'subagent_session',
      sessionId: this.child,
      state: 'running',
      title,
    });
    const key = `${this.parent}/${this.child}`;
    if (!model.launched.has(key)) {
      model.rows.set(key, title);
      if (!model.firstCreator.has(this.child)) model.firstCreator.set(this.child, this.parent);
    }
    const trail = [...(trails.get(model) ?? []), this.toString()];
    trails.set(model, trail);
    compare(model, real, trail.join(' → '));
  }
  toString(): string {
    return `announce(${this.parent},${this.child})`;
  }
}

const pair = fc.tuple(fc.constantFrom(...PARENTS), fc.constantFrom(...CHILDREN));
const commands = fc.commands(
  [pair.map(([p, c]) => new Launch(p, c)), pair.map(([p, c]) => new Announce(p, c))],
  { maxCommands: 12 }
);

describe('subagent row lookup (property)', () => {
  it('finds each row in the transcript that created it', () => {
    fc.assert(
      fc.property(commands, (cmds) => {
        const root = new AcpTranscriptParser({ conversationId: 'c' });
        const transcripts = new SubagentTranscripts('c', () => {}, { root });
        for (const parent of PARENTS) {
          transcripts.settle({ kind: 'subagent_session', sessionId: parent, state: 'running' });
          transcripts.push(parent, {
            kind: 'message',
            role: 'assistant',
            messageId: null,
            text: parent,
          });
        }
        const model: Model = {
          launched: new Set(),
          rows: new Map(),
          firstCreator: new Map(),
          step: 0,
        };
        fc.modelRun(() => ({ model, real: { root, transcripts } }), cmds);
      })
    );
  });
});
