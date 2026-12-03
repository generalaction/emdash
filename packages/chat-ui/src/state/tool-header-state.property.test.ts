// Law: for every tool tree and set of calls awaiting permission, every collapsible header
// surfaces exactly the activity, permission requests and errors of the tool calls it hides.
// Guards: 5c6737e0b7 (#3119) surface alerts on collapsed tool groups; the header state it added
//   (deriveToolHeaderState), not the CollapseHeader rendering
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ToolNode, ToolStatus } from '@/model';
import { deriveToolHeaderState, type ToolHeaderState } from './tool-header-state';

type Shape = { group: boolean; status: ToolStatus; pending: boolean; children: Shape[] };

const statusArb = fc.constantFrom<ToolStatus>('running', 'done', 'error');

const shapeOf = (children: fc.Arbitrary<Shape[]>): fc.Arbitrary<Shape> =>
  fc.record({ group: fc.boolean(), status: statusArb, pending: fc.boolean(), children });

const { shape } = fc.letrec<{ shape: Shape }>((tie) => ({
  shape: fc.oneof(
    { maxDepth: 4, depthIdentifier: 'tool-tree' },
    shapeOf(fc.constant([])),
    shapeOf(fc.array(tie('shape'), { minLength: 1, maxLength: 3, depthIdentifier: 'tool-tree' }))
  ),
}));

/** Builds a ToolNode tree with unique ids and the set of tool calls awaiting permission. */
function build(root: Shape): { node: ToolNode; pending: Set<string> } {
  const pending = new Set<string>();
  let counter = 0;
  const toNode = (s: Shape): ToolNode => {
    const id = `n${counter++}`;
    const children = s.children.map(toNode);
    if (s.group) {
      // A synthetic group's own status is a lossy aggregate; vary it independently.
      return {
        kind: 'tool-group',
        id,
        seq: 0,
        label: 'Tool run',
        groupKind: 'tool-run',
        status: s.status,
        children,
      };
    }
    if (s.pending) pending.add(id);
    return {
      kind: 'execute-tool-call',
      id,
      seq: 0,
      toolCallId: id,
      title: id,
      status: s.status,
      ...(children.length > 0 ? { children } : {}),
    };
  };
  return { node: toNode(root), pending };
}

/** Same fold as the tool-group segmenter: children first, then the node. */
function derive(node: ToolNode, pending: ReadonlySet<string>): ToolHeaderState {
  const children = 'children' in node ? (node.children ?? []) : [];
  return deriveToolHeaderState(
    node,
    children.map((child) => derive(child, pending)),
    pending
  );
}

function* subtrees(node: ToolNode): Generator<ToolNode> {
  yield node;
  const children = 'children' in node ? (node.children ?? []) : [];
  for (const child of children) yield* subtrees(child);
}

/** Reference semantics: what the real tool calls in a subtree say. */
function expected(node: ToolNode, pending: ReadonlySet<string>) {
  const calls = [...subtrees(node)].filter((n) => n.kind !== 'tool-group');
  const callStates = calls.map((call) => ({
    running: call.status === 'running',
    pending: 'toolCallId' in call && pending.has(call.toolCallId),
    error: call.status === 'error',
  }));
  return {
    active: callStates.some((c) => c.running && !c.pending),
    awaitingPermission: callStates.some((c) => c.pending),
    error: callStates.some((c) => c.error),
  };
}

describe('deriveToolHeaderState (property)', () => {
  it(
    'for every tool tree and pending-permission set, every collapsible header surfaces exactly ' +
      'the activity, permission requests and failures of the tool calls it hides',
    () => {
      fc.assert(
        fc.property(shape, (root) => {
          const { node, pending } = build(root);
          for (const sub of subtrees(node)) {
            const state = derive(sub, pending);
            const want = expected(sub, pending);
            expect({
              active: state.active,
              awaitingPermission: state.awaitingPermission,
              error: state.error,
            }).toEqual(want);
            // An error badge always carries a tooltip; no tooltip without an error.
            expect(state.errorTitle !== undefined).toBe(want.error);
          }
        })
      );
    }
  );
});
