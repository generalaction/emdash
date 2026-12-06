import { arrayMove } from '@dnd-kit/sortable';
import type { SidebarRow } from './sidebar-store';

export type GroupDrop = {
  /** Position among the other groups, not counting the moved group. */
  index: number;
  /** Row the dragged header slides to, so the list shows where it will land. */
  slot: number;
};

/**
 * Where a group dropped on row `to` lands. A group only sits between whole
 * groups: dropped on a header it takes that header's place, dropped on a
 * project it goes right after that project's group (first when the project is
 * ungrouped). `slot` is the row it lands on, which the sliding rows show.
 * `null` when nothing changes.
 */
export function groupDrop(rows: readonly SidebarRow[], from: number, to: number): GroupDrop | null {
  const dragged = rows[from];
  const over = rows[to];
  if (dragged?.kind !== 'group' || !over || over.kind === 'task' || from === to) return null;
  const others = rows.filter((_, i) => i !== from);
  const headers = others.flatMap((row) => (row.kind === 'group' ? [row.groupId] : []));
  let index = 0;
  if (over.kind === 'group') {
    index = headers.indexOf(over.groupId) + (from < to ? 1 : 0);
  } else {
    const header = sectionHeader(rows, to, from);
    index = header ? headers.indexOf(header) + 1 : 0;
  }
  const current = rows.slice(0, from).filter((row) => row.kind === 'group').length;
  if (index === current) return null;
  const next = headers[index];
  const slot = others.findIndex((row) => row.kind === 'group' && row.groupId === next);
  return { index, slot: slot === -1 ? others.length : slot };
}

/** Id of the group header above row `at`, skipping row `skip`; `undefined` when ungrouped. */
function sectionHeader(rows: readonly SidebarRow[], at: number, skip: number): string | undefined {
  for (let i = at - 1; i >= 0; i--) {
    const row = rows[i];
    if (i !== skip && row?.kind === 'group') return row.groupId;
  }
  return undefined;
}

export type ProjectPlacement = {
  /** Group to place the project in; `null` for the ungrouped section. */
  groupId: string | null;
  /** Position among that section's projects, not counting the moved project. */
  index: number;
};

/**
 * Where a project lands after the sortable list moves its row from `from` to
 * `to`, as the sliding rows show it: in the section of the nearest group
 * header above it (none means ungrouped), after the projects between that
 * header and it. Moving above the first header ungroups the project.
 */
export function projectPlacementAfterMove(
  rows: readonly SidebarRow[],
  from: number,
  to: number
): ProjectPlacement | null {
  const moved = arrayMove([...rows], from, to);
  if (moved[to]?.kind !== 'project') return null;
  let groupId: string | null = null;
  let index = 0;
  for (let i = to - 1; i >= 0; i--) {
    const row = moved[i];
    if (row?.kind === 'group') {
      groupId = row.groupId;
      break;
    }
    if (row?.kind === 'project') index++;
  }
  return { groupId, index };
}

/**
 * Target index for a project dropped on row `to`. A group header always means
 * "into this group": coming from below, the list would put the project above
 * the header (in the section before it), so it takes the slot just under the
 * header instead. Every other target is used as is.
 */
export function projectDropIndex(rows: readonly SidebarRow[], from: number, to: number): number {
  return rows[to]?.kind === 'group' && from > to ? to + 1 : to;
}
