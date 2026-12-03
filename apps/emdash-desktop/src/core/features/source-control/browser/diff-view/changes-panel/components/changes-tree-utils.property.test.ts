/**
 * Property tests for the changes tree (`buildChangesTree`).
 *
 * Law: for every list of changes with distinct display paths (relative, absolute, under or
 * outside the root, any segment names, including a path that is both a file and the parent
 * directory of another changed path), with or without a root path:
 * - every change appears exactly once in the tree, as a file node at its display path, and
 *   `changeByPath` maps that node path back to the change;
 * - file nodes have no children, and every child's path is its parent's path plus its name;
 * - no two siblings share a type and a path.
 *
 * Guards:
 * - 2df17a2d7d fix(diff-view): render tree when file is replaced by directory (#2213).
 * - 751740cd5a fix(pr): render changed files in tree view (absolute paths lost their leading
 *   slash, so file rows had no change) (#2786).
 */
import type { GitChange } from '@emdash/core/runtimes/git/api';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { NestedFileNode } from '@core/features/editor/api/browser/file-tree/tree-utils';
import { buildChangesTree } from './changes-tree-utils';

// A small alphabet makes file/directory collisions (`a` and `a/b`) common.
const segment = fc.constantFrom('a', 'b', 'a b', 'ü', '.x', 'src', 'é"q');
const relative = fc.array(segment, { minLength: 1, maxLength: 3 }).map((parts) => parts.join('/'));
const ROOT = '/repo';

/**
 * Where a change must appear, worked out here rather than by the code under test: generated
 * paths have no repeated or trailing slashes, so a path under the root loses the root prefix and
 * every other path is shown as given.
 */
function expectedDisplay(changePath: string, rootPath: string | null | undefined): string {
  return rootPath && changePath.startsWith(`${rootPath}/`)
    ? changePath.slice(rootPath.length + 1)
    : changePath;
}

const changePath = (withRoot: boolean) =>
  fc.oneof(
    relative,
    relative.map((rel) => `/${rel}`),
    relative.map((rel) => `/other/${rel}`),
    ...(withRoot ? [relative.map((rel) => `${ROOT}/${rel}`)] : [])
  );

const status = fc.constantFrom<GitChange['status']>('added', 'modified', 'deleted', 'renamed');

const input = fc.boolean().chain((withRoot) =>
  fc
    .uniqueArray(
      fc.record({
        path: changePath(withRoot),
        status,
        additions: fc.nat(5),
        deletions: fc.nat(5),
      }),
      {
        maxLength: 8,
        selector: (change) => expectedDisplay(change.path, withRoot ? ROOT : null),
      }
    )
    .map((changes) => ({ changes: changes as GitChange[], rootPath: withRoot ? ROOT : undefined }))
);

function childPath(parent: string, name: string): string {
  return parent === '/' ? `/${name}` : `${parent}/${name}`;
}

describe('buildChangesTree', () => {
  it('shows every change once as a file node that maps back to it', () => {
    fc.assert(
      fc.property(input, ({ changes, rootPath }) => {
        const tree = buildChangesTree(changes, rootPath);
        const files: NestedFileNode[] = [];
        const visit = (nodes: NestedFileNode[], parent: string | null) => {
          const keys = nodes.map((node) => `${node.type}:${node.path}`);
          expect(new Set(keys).size).toBe(keys.length);
          for (const node of nodes) {
            if (parent !== null) expect(node.path).toBe(childPath(parent, node.name));
            if (node.type === 'file') {
              expect(node.children).toEqual([]);
              files.push(node);
            }
            visit(node.children, node.path);
          }
        };
        visit(tree.rootNodes, null);

        const expected = changes.map((change) => expectedDisplay(change.path, rootPath));
        expect(files.map((node) => node.path).sort()).toEqual([...expected].sort());
        for (const node of files) {
          const change = tree.changeByPath.get(node.path);
          expect(change).toBeDefined();
          expect(expectedDisplay(change!.path, rootPath)).toBe(node.path);
        }
      })
    );
  });
});
