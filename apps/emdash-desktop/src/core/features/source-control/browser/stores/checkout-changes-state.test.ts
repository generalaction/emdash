import type { CheckoutStatusState, GitChange, GitStatusCode } from '@emdash/core/runtimes/git/api';
import { describe, expect, it } from 'vitest';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import {
  projectCheckoutChanges,
  reduceStageAll,
  reduceStageFiles,
  reduceUnstageFiles,
  type CheckoutChangesState,
} from './checkout-changes-state';

describe('checkout changes state', () => {
  it('shows files named like Object.prototype members as ordinary changes', () => {
    // As the renderer receives status over Wire: JSON/structured clone keep `__proto__` as an
    // own key of the entries record.
    const status = JSON.parse(
      JSON.stringify({
        kind: 'ok',
        entries: Object.fromEntries(
          ['__proto__', 'constructor', 'toString', 'hasOwnProperty'].map((path, index) => [
            path,
            {
              path,
              index: index % 2 === 0 ? 'unmodified' : 'modified',
              worktree: index % 2 === 0 ? 'modified' : 'unmodified',
              isConflicted: false,
            },
          ])
        ),
        summary: { staged: 2, unstaged: 2, conflicted: 0, untracked: 0 },
        operation: 'none',
      })
    ) as CheckoutStatusState;

    const projected = projectCheckoutChanges(status, { staged: [], unstaged: [] });

    expect(projected.unstaged.map((entry) => entry.path)).toEqual(['__proto__', 'toString']);
    expect(projected.staged.map((entry) => entry.path)).toEqual(['constructor', 'hasOwnProperty']);
    expect(projected.unstaged[0]).toEqual(change('__proto__', 'modified', 0, 0));
  });

  it('derives side membership from status and enriches it with side-specific diff metadata', () => {
    const status = okStatus({
      'partial.ts': {
        index: 'added',
        worktree: 'modified',
      },
      'staged.ts': {
        index: 'deleted',
        worktree: 'unmodified',
      },
    });
    const metadata: CheckoutChangesState = {
      staged: [change('partial.ts', 'added', 2), change('staged.ts', 'deleted', 0, 3)],
      unstaged: [change('partial.ts', 'modified', 1, 1)],
    };

    expect(projectCheckoutChanges(status, metadata)).toEqual(metadata);
  });

  it('uses status as the authority for membership', () => {
    const metadata: CheckoutChangesState = {
      staged: [change('stale.ts', 'modified', 3)],
      unstaged: [change('stale.ts', 'modified', 3)],
    };

    expect(projectCheckoutChanges(okStatus({}), metadata)).toEqual({ staged: [], unstaged: [] });
  });

  it('projects untracked files missing from git diff as unstaged additions', () => {
    const projected = projectCheckoutChanges(
      okStatus({
        'new.ts': {
          index: 'untracked',
          worktree: 'untracked',
        },
      }),
      { staged: [], unstaged: [] }
    );

    expect(projected).toEqual({
      staged: [],
      unstaged: [change('new.ts', 'added', 0, 0)],
    });
  });

  it('moves only the selected side of a partially staged file', () => {
    const changes: CheckoutChangesState = {
      staged: [change('partial.ts', 'added', 2)],
      unstaged: [change('partial.ts', 'modified', 1, 1), change('other.ts')],
    };

    reduceStageFiles(changes, { paths: ['partial.ts'] });
    expect(changes).toEqual({
      staged: [change('partial.ts', 'modified', 1, 1)],
      unstaged: [change('other.ts')],
    });

    reduceUnstageFiles(changes, { paths: ['partial.ts'] });
    expect(changes).toEqual({
      staged: [],
      unstaged: [change('other.ts'), change('partial.ts', 'modified', 1, 1)],
    });
  });

  it('takes untracked line counts from host status, and shows none when the host sends none', () => {
    const status = okStatus({
      'small.md': { index: 'untracked', worktree: 'untracked' },
      'large.txt': { index: 'untracked', worktree: 'untracked' },
      'data.bin': { index: 'untracked', worktree: 'untracked' },
      'old-host.md': { index: 'untracked', worktree: 'untracked' },
    });
    if (status.kind !== 'ok') throw new Error('expected ok');
    status.entries[portablePath('small.md')]!.untrackedStats = { lines: 4, binary: false };
    status.entries[portablePath('large.txt')]!.untrackedStats = { lines: null, binary: false };
    status.entries[portablePath('data.bin')]!.untrackedStats = { lines: null, binary: true };

    // Stale metadata from an earlier refresh never overrides status for untracked entries.
    const projected = projectCheckoutChanges(status, {
      staged: [],
      unstaged: [change('small.md', 'added', 99)],
    });

    expect(projected.unstaged).toEqual([
      change('small.md', 'added', 4),
      change('large.txt', 'added', 0),
      change('data.bin', 'added', 0),
      change('old-host.md', 'added', 0),
    ]);
  });

  it('stages all files with one entry per path', () => {
    const changes: CheckoutChangesState = {
      staged: [change('partial.ts', 'added', 2)],
      unstaged: [change('partial.ts', 'modified', 1, 1), change('other.ts')],
    };

    reduceStageAll(changes);

    expect(changes).toEqual({
      staged: [change('partial.ts', 'modified', 1, 1), change('other.ts')],
      unstaged: [],
    });
  });
});

function change(
  path: string,
  status: GitChange['status'] = 'modified',
  additions = 1,
  deletions = 0
): GitChange {
  return { path: portablePath(path), status, additions, deletions };
}

function okStatus(
  entries: Record<
    string,
    {
      index: GitStatusCode;
      worktree: GitStatusCode;
    }
  >
): CheckoutStatusState {
  const statusEntries: Extract<CheckoutStatusState, { kind: 'ok' }>['entries'] = {};
  for (const [path, entry] of Object.entries(entries)) {
    const portable = portablePath(path);
    statusEntries[portable] = { path: portable, ...entry, isConflicted: false };
  }
  return {
    kind: 'ok',
    entries: statusEntries,
    summary: { staged: 0, unstaged: 0, conflicted: 0, untracked: 0 },
    operation: 'none',
  };
}
