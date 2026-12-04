// Law: for every root and relative input of names, `.` and `..` (any separator mix), the resolved
// runtime path is the lexical resolution of root/input, climbing above the filesystem root is
// rejected, and resolving is idempotent.
// Guards: 939c7c5a94 (#3004) resolve parent-relative runtime paths (`..` out of the root)
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  absoluteRuntimePath,
  hostPathFromNative,
  nativePathFromHost,
  relativeRuntimePath,
} from './paths';

type Dialect = 'posix' | 'win32';

const nameArb = fc.constantFrom('a', 'b', 'src');
const rootSegmentsArb = fc.array(nameArb, { maxLength: 3 });
const inputSegmentsArb = fc.array(fc.constantFrom('a', 'b', '.', '..'), {
  minLength: 1,
  maxLength: 6,
});

function nativeRoot(dialect: Dialect, segments: readonly string[]): string {
  return dialect === 'posix' ? `/${segments.join('/')}` : `C:\\${segments.join('\\')}`;
}

/** Joins input segments with any mix of separators the dialect accepts. */
function joinInput(segments: readonly string[], separators: readonly boolean[]): string {
  return segments
    .map((segment, index) =>
      index === 0 ? segment : `${separators[index] ? '\\' : '/'}${segment}`
    )
    .join('');
}

/** Lexical resolution: `.` stays, `..` drops one segment, climbing above the root fails. */
function resolveModel(root: readonly string[], input: readonly string[]): string[] | null {
  const stack = [...root];
  for (const segment of input) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return stack;
}

const caseArb = fc.record({
  dialect: fc.constantFrom<Dialect>('posix', 'win32'),
  root: rootSegmentsArb,
  input: inputSegmentsArb,
  separators: fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
});

describe('absoluteRuntimePath properties', () => {
  it('for every root and every relative path of names, `.` and `..`, the result is the lexical resolution of root/input, and climbing above the filesystem root is rejected', () => {
    fc.assert(
      fc.property(caseArb, ({ dialect, root, input, separators }) => {
        const rootPath = hostPathFromNative(nativeRoot(dialect, root));
        const expected = resolveModel(root, input);
        const run = () =>
          nativePathFromHost(absoluteRuntimePath(rootPath, joinInput(input, separators)));
        if (expected === null) {
          expect(run).toThrow();
        } else {
          expect(run()).toBe(nativeRoot(dialect, expected));
        }
      })
    );
  });

  it('for every root and resolvable relative path, resolving is idempotent: re-resolving the result (absolute, or relative to the root when inside it) gives the same path', () => {
    fc.assert(
      fc.property(caseArb, ({ dialect, root, input, separators }) => {
        const expected = resolveModel(root, input);
        if (expected === null) return;
        const rootPath = hostPathFromNative(nativeRoot(dialect, root));
        const once = nativePathFromHost(
          absoluteRuntimePath(rootPath, joinInput(input, separators))
        );
        expect(nativePathFromHost(absoluteRuntimePath(rootPath, once))).toBe(once);
        const inside = root.every((segment, index) => expected[index] === segment);
        if (inside) {
          const relative = relativeRuntimePath(rootPath, once);
          expect(nativePathFromHost(absoluteRuntimePath(rootPath, relative))).toBe(once);
        }
      })
    );
  });
});
