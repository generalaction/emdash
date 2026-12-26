import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { openFile } from './open-file';

const mocks = vi.hoisted(() => ({
  getTaskComposition: vi.fn(),
  transition: vi.fn(),
}));

vi.mock('@core/primitives/telemetry/browser/focus-tracker', () => ({
  focusTracker: { transition: mocks.transition },
}));

vi.mock('./task-composition-selectors', () => ({
  getTaskComposition: mocks.getTaskComposition,
}));

function fakeComposition() {
  return {
    paneLayout: { open: vi.fn() },
    setFocusedRegion: vi.fn(),
    revealWorkspaceFile: vi.fn(),
  };
}

const CONTEXT = { projectId: 'project-1', taskId: 'task-1' };

describe('openFile placement policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens a pinned tab in the active pane by default and does not reveal', () => {
    const composition = fakeComposition();
    mocks.getTaskComposition.mockReturnValue(composition);

    const opened = openFile(hostFileRefFromNativePath('/repo/src/a.ts'), { context: CONTEXT });

    expect(opened).toBe(true);
    expect(mocks.getTaskComposition).toHaveBeenCalledWith('project-1', 'task-1');
    expect(composition.paneLayout.open).toHaveBeenCalledWith(
      'file',
      { path: '/repo/src/a.ts' },
      { preview: false, target: 'active' }
    );
    expect(mocks.transition).not.toHaveBeenCalled();
    expect(composition.setFocusedRegion).not.toHaveBeenCalled();
    expect(composition.revealWorkspaceFile).not.toHaveBeenCalled();
  });

  it('passes preview and right-pane target through to the pane layout', () => {
    const composition = fakeComposition();
    mocks.getTaskComposition.mockReturnValue(composition);

    openFile(hostFileRefFromNativePath('/repo/src/a.ts'), {
      context: CONTEXT,
      preview: true,
      target: 'right',
    });

    expect(composition.paneLayout.open).toHaveBeenCalledWith(
      'file',
      { path: '/repo/src/a.ts' },
      { preview: true, target: 'right' }
    );
  });

  it('reveal moves focus to the editor and reveals the file in the sidebar', () => {
    const composition = fakeComposition();
    mocks.getTaskComposition.mockReturnValue(composition);

    openFile(hostFileRefFromNativePath('/repo/src/a.ts'), { context: CONTEXT, reveal: true });

    expect(mocks.transition).toHaveBeenCalledWith({ mainPanel: 'editor' }, 'panel_switch');
    expect(composition.setFocusedRegion).toHaveBeenCalledWith('main');
    expect(composition.revealWorkspaceFile).toHaveBeenCalledWith('/repo/src/a.ts');
  });

  it('returns false when the context resolves to no composition', () => {
    mocks.getTaskComposition.mockReturnValue(undefined);

    const opened = openFile(hostFileRefFromNativePath('/repo/src/a.ts'), { context: CONTEXT });

    expect(opened).toBe(false);
  });
});
