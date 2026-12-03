import { describe, expect, it } from 'vitest';
import { workspaceDeleteDescription } from './workspace-delete-description';

const BASE = 'This removes the workspace. Linked tasks are deleted with their owned worktrees.';
const clean = { added: 0, removed: 0, ahead: 0, behind: 0 };

describe('workspaceDeleteDescription', () => {
  it('names uncommitted changes Git reports', () => {
    expect(
      workspaceDeleteDescription({
        gitStats: { ...clean, added: 12, removed: 3 },
        row: { hasActiveSessions: false },
      })
    ).toBe(`${BASE} Its uncommitted changes (+12 -3) are deleted with it.`);
  });

  it('warns that a worktree Git cannot read may hold uncommitted changes', () => {
    expect(workspaceDeleteDescription({ row: { hasActiveSessions: false } })).toBe(
      `${BASE} Its Git status cannot be read, so it may hold uncommitted changes; ` +
        'they are deleted with it.'
    );
  });

  it('adds nothing for a clean worktree', () => {
    expect(workspaceDeleteDescription({ gitStats: clean, row: { hasActiveSessions: false } })).toBe(
      BASE
    );
  });
});
