import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openConfirm: vi.fn(
    async (_dialog: { title: string; description: ReactNode; confirmLabel: string }) =>
      ({ success: true as const, data: undefined }) as
        | { success: true; data: undefined }
        | { success: false }
  ),
  listAutomations: vi.fn(async (): Promise<Array<{ id: string; name: string }>> => []),
  deleteProject: vi.fn(async (_projectId: string) => undefined),
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => mocks.openConfirm,
}));

vi.mock('@core/features/automations/api/browser/client', () => ({
  getAutomationsClient: async () => ({ list: mocks.listAutomations }),
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectManagerStore: () => ({ deleteProject: mocks.deleteProject }),
}));

const { useConfirmDeleteProject } = await import('./use-confirm-delete-project');

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('useConfirmDeleteProject', () => {
  let host: HTMLDivElement;
  let root: Root;
  let confirmDeleteProject: ReturnType<typeof useConfirmDeleteProject> | undefined;

  function Harness() {
    confirmDeleteProject = useConfirmDeleteProject();
    return null;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.openConfirm.mockResolvedValue({ success: true, data: undefined });
    mocks.listAutomations.mockResolvedValue([]);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(<Harness />);
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('explains folder preservation and conditional Emdash worktree deletion when no automations exist', async () => {
    const onDeleted = vi.fn();
    await confirmDeleteProject!({
      projectId: 'proj-1',
      projectLabel: 'My Repo',
      onDeleted,
    });

    expect(mocks.openConfirm).toHaveBeenCalledWith({
      title: 'Delete project',
      confirmLabel: 'Delete',
      description:
        '"My Repo" will be deleted from Emdash. The project folder stays on disk. Emdash-created worktrees (including untracked files in them) are deleted when their workspace record is available; otherwise they stay on disk.',
    });
    expect(mocks.deleteProject).toHaveBeenCalledWith('proj-1');
    expect(onDeleted).toHaveBeenCalledOnce();
  });

  it('renders the same summary alongside detached automations', async () => {
    mocks.listAutomations.mockResolvedValue([{ id: 'auto-1', name: 'Nightly triage' }]);

    await confirmDeleteProject!({
      projectId: 'proj-1',
      projectLabel: 'My Repo',
    });

    const dialog = mocks.openConfirm.mock.calls[0]?.[0];
    const preview = document.createElement('div');
    document.body.append(preview);
    const previewRoot = createRoot(preview);
    try {
      await act(async () => {
        previewRoot.render(<>{dialog?.description}</>);
      });
      expect(preview.textContent).toContain('The project folder stays on disk.');
      expect(preview.textContent).toContain(
        'Emdash-created worktrees (including untracked files in them) are deleted when their workspace record is available; otherwise they stay on disk.'
      );
      expect(preview.textContent).toContain('Nightly triage');
    } finally {
      await act(async () => previewRoot.unmount());
      preview.remove();
    }
  });

  it('does not delete when the confirmation modal is cancelled', async () => {
    mocks.openConfirm.mockResolvedValue({ success: false });
    const onDeleted = vi.fn();

    await confirmDeleteProject!({
      projectId: 'proj-1',
      projectLabel: 'My Repo',
      onDeleted,
    });

    expect(mocks.deleteProject).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
  });
});
