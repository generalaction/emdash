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

  it('describes the removal accurately: the project folder stays, Emdash-created worktrees are deleted or queued for deletion', async () => {
    const onDeleted = vi.fn();

    await act(async () => {
      await confirmDeleteProject!({ projectId: 'project-1', projectLabel: 'Alpha', onDeleted });
    });

    expect(mocks.openConfirm).toHaveBeenCalledTimes(1);
    const [dialog] = mocks.openConfirm.mock.calls[0]!;
    expect(dialog.title).toBe('Delete project');
    expect(dialog.confirmLabel).toBe('Delete');
    // deleteProject untracks the repository root but deletes provenance
    // (Emdash-created) worktrees through the Host verb, queueing a durable
    // deletion tombstone when the host is unavailable — the confirmation
    // must not claim worktrees stay on the filesystem.
    expect(dialog.description).toContain('"Alpha" will be deleted.');
    expect(dialog.description).toContain('The project folder will stay on the filesystem');
    expect(dialog.description).toContain('worktrees that Emdash created for this project');
    expect(dialog.description).toContain('will be deleted');
    expect(dialog.description).toContain('queued for deletion if their host is unavailable');
    expect(dialog.description).not.toContain('worktrees will stay');
    expect(mocks.deleteProject).toHaveBeenCalledWith('project-1');
    expect(onDeleted).toHaveBeenCalledOnce();
  });

  it('keeps the accurate removal description when automations are detached', async () => {
    mocks.listAutomations.mockResolvedValueOnce([{ id: 'automation-1', name: 'Nightly checks' }]);

    await act(async () => {
      await confirmDeleteProject!({ projectId: 'project-1', projectLabel: 'Alpha' });
    });

    const [dialog] = mocks.openConfirm.mock.calls[0]!;
    const descriptionHost = document.createElement('div');
    const descriptionRoot = createRoot(descriptionHost);
    await act(async () => {
      descriptionRoot.render(<div>{dialog.description}</div>);
    });

    expect(descriptionHost.textContent).toContain('The project folder will stay on the filesystem');
    expect(descriptionHost.textContent).toContain('worktrees that Emdash created for this project');
    expect(descriptionHost.textContent).toContain('will be deleted');
    expect(descriptionHost.textContent).not.toContain('worktrees will stay');
    expect(descriptionHost.textContent).toContain('Nightly checks');
    expect(mocks.deleteProject).toHaveBeenCalledWith('project-1');

    await act(async () => descriptionRoot.unmount());
  });

  it('does not delete the project when the confirmation is dismissed', async () => {
    mocks.openConfirm.mockResolvedValueOnce({ success: false });

    await act(async () => {
      await confirmDeleteProject!({ projectId: 'project-1', projectLabel: 'Alpha' });
    });

    expect(mocks.deleteProject).not.toHaveBeenCalled();
  });
});
