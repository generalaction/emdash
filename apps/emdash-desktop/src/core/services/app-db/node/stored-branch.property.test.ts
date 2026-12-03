/**
 * Property: the stored branch column round-trips current values and reads every historical
 * value as "a branch" or "absent", never as a wrong branch and never by throwing.
 *
 * Laws:
 *  - round trip: for every branch ref b (local or remote, any non-empty name, optional
 *    remote), `fromStoredBranch(toStoredBranch(b))` equals b;
 *  - totality: for every string s, `fromStoredBranch(s)` does not throw and returns
 *    undefined or a ref with a non-empty branch name;
 *  - historical plain names: when s is not JSON → `{ local, s }`; when s is a JSON string
 *    → that string as a local branch (the JSON empty string `""` is not covered);
 *    when s is JSON `null` → absent; when s is other JSON
 *    scalar (a number, `true`) → `{ local, s }` (a branch may be named "123").
 *
 * Guards:
 *  - bc680e5116 (#2254) a source branch stored as JSON `null` was read as a local branch
 *    literally named "null".
 */
import fc from 'fast-check';
import { describe, it } from 'vitest';
import type { GitBranchRef } from '@core/primitives/git/api';
import { fromStoredBranch, toStoredBranch } from './stored-branch';

const name = fc.string({ minLength: 1, maxLength: 12 });
const remote = fc.record({ name: fc.constantFrom('origin', 'upstream'), url: fc.string() });
const branchRef: fc.Arbitrary<GitBranchRef> = fc.oneof(
  fc.record({ type: fc.constant('local' as const), branch: name }),
  fc.record({ type: fc.constant('local' as const), branch: name, remote }),
  fc.record({ type: fc.constant('remote' as const), branch: name, remote })
);
const stored = fc.oneof(
  fc.constantFrom('null', 'true', 'false', '123', '"main"', '""', '{}', '[1]', ' {"x":1}'),
  fc.string({ maxLength: 16 }),
  fc.json()
);

function classify(s: string): unknown {
  try {
    return { json: JSON.parse(s) as unknown };
  } catch {
    return { plain: true };
  }
}

describe('stored branch column (property)', () => {
  it('round-trips every branch ref', () => {
    fc.assert(
      fc.property(branchRef, (b) => {
        const back = fromStoredBranch(toStoredBranch(b));
        if (JSON.stringify(back) !== JSON.stringify(b)) {
          throw new Error(`${JSON.stringify(b)} read back as ${JSON.stringify(back)}`);
        }
      })
    );
  });

  it('reads every historical text as a branch or as absent', () => {
    fc.assert(
      fc.property(stored, (s) => {
        const read = fromStoredBranch(s);
        if (read !== undefined && !(typeof read.branch === 'string' && read.branch.length > 0)) {
          throw new Error(`${JSON.stringify(s)} → invalid ${JSON.stringify(read)}`);
        }
        if (s === '') return;
        const shape = classify(s) as { json?: unknown; plain?: boolean };
        const first = s.trimStart()[0];
        if (shape.plain) {
          if (JSON.stringify(read) !== JSON.stringify({ type: 'local', branch: s })) {
            throw new Error(`plain ${JSON.stringify(s)} → ${JSON.stringify(read)}`);
          }
        } else if (shape.json === null) {
          if (read !== undefined) throw new Error(`JSON null read as ${JSON.stringify(read)}`);
        } else if (shape.json === '') {
          // Not covered: the JSON empty string.
        } else if (typeof shape.json === 'string') {
          const expected = { type: 'local', branch: shape.json };
          if (JSON.stringify(read) !== JSON.stringify(expected)) {
            throw new Error(`JSON string ${s} → ${JSON.stringify(read)}`);
          }
        } else if (typeof shape.json !== 'object' && first !== '{' && first !== '[') {
          if (JSON.stringify(read) !== JSON.stringify({ type: 'local', branch: s })) {
            throw new Error(`JSON scalar ${s} → ${JSON.stringify(read)}`);
          }
        }
      })
    );
  });
});
