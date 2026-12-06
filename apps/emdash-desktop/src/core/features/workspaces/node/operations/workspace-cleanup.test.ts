import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { describe, expect, it } from 'vitest';
import {
  HostRecordSnapshots,
  selectWorkspaceCleanup,
  type HostRecordIndex,
  type WorkspaceCleanupRow,
} from './workspace-cleanup';

const UNTRACKED_AT = '2026-01-01T00:00:00.000Z';

function row(id: string, overrides: Partial<WorkspaceCleanupRow> = {}): WorkspaceCleanupRow {
  return {
    id,
    kind: 'worktree',
    location: 'local',
    sshConnectionId: null,
    parentId: null,
    observedStatus: 'present',
    deletionTombstone: null,
    untrackedAt: UNTRACKED_AT,
    ...overrides,
  };
}

/** The local host has delivered a snapshot that lists exactly these ids. */
function localSnapshot(...ids: string[]): HostRecordIndex {
  const snapshots = new HostRecordSnapshots();
  snapshots.record(LOCAL_HOST_REF, ids);
  return snapshots;
}

function select(
  rows: WorkspaceCleanupRow[],
  options: {
    taskWorkspaceIds?: string[];
    projectWorkspaceIds?: string[];
    hostRecords?: HostRecordIndex;
  } = {}
) {
  return selectWorkspaceCleanup({
    rows,
    taskWorkspaceIds: new Set(options.taskWorkspaceIds ?? []),
    projectWorkspaceIds: new Set(options.projectWorkspaceIds ?? []),
    hostRecords: options.hostRecords ?? localSnapshot(),
  });
}

describe('selectWorkspaceCleanup', () => {
  it('purges untracked rows that nothing references and the host no longer lists', () => {
    const selection = select([row('dead'), row('live', { untrackedAt: null })]);

    expect(selection).toEqual({ untrackIds: [], purgeIds: ['dead'], waitingForHostCount: 0 });
  });

  it('never selects rows that a task or a project references', () => {
    const selection = select(
      [
        row('task-ref'),
        row('project-ref', { kind: 'repository' }),
        row('missing-task-ref', { untrackedAt: null, observedStatus: 'missing' }),
      ],
      { taskWorkspaceIds: ['task-ref', 'missing-task-ref'], projectWorkspaceIds: ['project-ref'] }
    );

    expect(selection.untrackIds).toEqual([]);
    expect(selection.purgeIds).toEqual([]);
  });

  it('leaves rows with a pending deletion tombstone to the reconcile sweep', () => {
    const tombstone = { version: '1' } as unknown as NonNullable<
      WorkspaceCleanupRow['deletionTombstone']
    >;
    const selection = select([
      row('abandoned', { deletionTombstone: tombstone }),
      row('pending', {
        untrackedAt: null,
        observedStatus: 'missing',
        deletionTombstone: tombstone,
      }),
    ]);

    expect(selection.untrackIds).toEqual([]);
    expect(selection.purgeIds).toEqual([]);
  });

  it('keeps untracked rows the host still lists, so sync cannot re-adopt them', () => {
    const selection = select([row('still-on-host'), row('gone')], {
      hostRecords: localSnapshot('still-on-host'),
    });

    expect(selection.purgeIds).toEqual(['gone']);
    expect(selection.waitingForHostCount).toBe(1);
  });

  it('keeps rows whose host has not delivered a snapshot or has no identity', () => {
    const selection = select(
      [
        row('remote', { location: 'remote', sshConnectionId: 'ssh-1' }),
        row('identity-lost', { location: null }),
      ],
      { hostRecords: localSnapshot() }
    );

    expect(selection.purgeIds).toEqual([]);
    expect(selection.waitingForHostCount).toBe(2);
  });

  it('untracks unreferenced missing worktrees and purges them only when the host confirms', () => {
    const selection = select(
      [
        row('missing-gone', { untrackedAt: null, observedStatus: 'missing' }),
        row('missing-listed', { untrackedAt: null, observedStatus: 'missing' }),
        row('present', { untrackedAt: null, observedStatus: 'present' }),
        row('missing-repo', { untrackedAt: null, observedStatus: 'missing', kind: 'repository' }),
      ],
      { hostRecords: localSnapshot('missing-listed') }
    );

    expect(selection.untrackIds).toEqual(['missing-gone', 'missing-listed']);
    expect(selection.purgeIds).toEqual(['missing-gone']);
    expect(selection.waitingForHostCount).toBe(0);
  });

  it('keeps a parent row while a row that stays still points at it', () => {
    const selection = select([
      row('parent', { kind: 'repository' }),
      row('child-kept', { parentId: 'parent', untrackedAt: null }),
      row('other-parent', { kind: 'repository' }),
      row('child-purged', { parentId: 'other-parent' }),
      row('missing-parent', { untrackedAt: null, observedStatus: 'missing' }),
      row('live-child', { parentId: 'missing-parent', untrackedAt: null }),
    ]);

    expect(selection.purgeIds).toEqual(['other-parent', 'child-purged']);
    expect(selection.untrackIds).toEqual([]);
  });
});

describe('HostRecordSnapshots', () => {
  it('stores ids per host and forgets them on detach', () => {
    const snapshots = new HostRecordSnapshots();
    const remote = hostRef('remote', 'ssh-1');
    snapshots.record(LOCAL_HOST_REF, ['a']);
    snapshots.record(remote, ['b']);

    expect(snapshots.recordIds(LOCAL_HOST_REF)).toEqual(new Set(['a']));
    snapshots.forget(LOCAL_HOST_REF);
    expect(snapshots.recordIds(LOCAL_HOST_REF)).toBeUndefined();
    expect(snapshots.recordIds(remote)).toEqual(new Set(['b']));
  });
});
