import { describe, expect, it } from 'vitest';
import {
  groupIndexAfterMove,
  projectDropIndex,
  projectPlacementAfterMove,
} from './group-drop-target';
import type { SidebarRow } from './sidebar-store';

// Folded for a project drag: 0 p-ungrouped | 1 [A] | 2 p-a1 | 3 p-a2 | 4 [B] | 5 [C] | 6 p-c
const rows: SidebarRow[] = [
  { kind: 'project', projectId: 'p-ungrouped' },
  { kind: 'group', groupId: 'A' },
  { kind: 'project', projectId: 'p-a1' },
  { kind: 'project', projectId: 'p-a2' },
  { kind: 'group', groupId: 'B' },
  { kind: 'group', groupId: 'C' },
  { kind: 'project', projectId: 'p-c' },
];

describe('groupIndexAfterMove', () => {
  // A dragged group is folded to its header: rows as in `rows` above.
  it('moves a group among the others', () => {
    expect(groupIndexAfterMove(rows, 5, 1)).toBe(0);
    expect(groupIndexAfterMove(rows, 1, 4)).toBe(1);
    expect(groupIndexAfterMove(rows, 1, 6)).toBe(2);
  });

  it('goes after a group when it lands among its projects', () => {
    expect(groupIndexAfterMove(rows, 5, 2)).toBe(1);
  });

  it('goes first when it lands among the ungrouped projects', () => {
    expect(groupIndexAfterMove(rows, 4, 0)).toBe(0);
  });
});

describe('projectPlacementAfterMove', () => {
  it('reorders within a group', () => {
    expect(projectPlacementAfterMove(rows, 2, 3)).toEqual({ groupId: 'A', index: 1 });
  });

  it('moves into the group under the header it lands below', () => {
    expect(projectPlacementAfterMove(rows, 0, 1)).toEqual({ groupId: 'A', index: 0 });
    expect(projectPlacementAfterMove(rows, 2, 4)).toEqual({ groupId: 'B', index: 0 });
  });

  it('moves into a following group after its projects', () => {
    expect(projectPlacementAfterMove(rows, 0, 6)).toEqual({ groupId: 'C', index: 1 });
  });

  it('ungroups when moved above the first group header (raw list move)', () => {
    expect(projectPlacementAfterMove(rows, 3, 1)).toEqual({ groupId: null, index: 1 });
    expect(projectPlacementAfterMove(rows, 6, 0)).toEqual({ groupId: null, index: 0 });
  });

  it('ignores moves of anything but a project', () => {
    expect(projectPlacementAfterMove(rows, 1, 0)).toBeNull();
  });
});

describe('projectDropIndex', () => {
  const place = (from: number, to: number) =>
    projectPlacementAfterMove(rows, from, projectDropIndex(rows, from, to));

  it('drops into a group whose header is reached from below', () => {
    expect(place(6, 4)).toEqual({ groupId: 'B', index: 0 });
    expect(place(6, 1)).toEqual({ groupId: 'A', index: 0 });
    expect(place(3, 1)).toEqual({ groupId: 'A', index: 0 });
  });

  it('drops into a group whose header is reached from above', () => {
    expect(place(0, 5)).toEqual({ groupId: 'C', index: 0 });
  });

  it('leaves project targets alone', () => {
    expect(projectDropIndex(rows, 6, 0)).toBe(0);
    expect(place(6, 0)).toEqual({ groupId: null, index: 0 });
  });
});
