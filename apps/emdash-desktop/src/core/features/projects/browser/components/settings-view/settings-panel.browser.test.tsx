import { err, ok } from '@emdash/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, ReattachProjectWorkspaceResult } from '@core/primitives/projects/api';
import type { ProjectSettingsError } from '../../../api/project-settings-page';

const mocks = vi.hoisted(() => ({
  project: {
    type: 'local',
    id: 'project-1',
    name: 'Alpha',
    path: '/projects/alpha',
    baseRef: 'main',
    repositoryWorkspaceId: 'repo-1',
    createdAt: '2026-08-13T00:00:00.000Z',
    updatedAt: '2026-08-13T00:00:00.000Z',
  } as Project,
  store: {
    pageData: {
      loading: false,
      error: undefined as string | undefined,
    },
    loadError: null as ProjectSettingsError | null,
    domains: null as Record<string, unknown> | null,
    durableDomains: null,
    hostDomains: { kind: 'unavailable' as const },
    configMigrations: null as unknown[] | null,
    load: vi.fn(async () => null),
    reattachWorkspace: vi.fn(async (): Promise<ReattachProjectWorkspaceResult> =>
      ok(mocks.project)
    ),
    save: vi.fn(),
    writeConfigToRepo: vi.fn(),
    migrateProjectConfig: vi.fn(),
  },
  confirmDeleteProject: vi.fn(async () => undefined),
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useCurrentViewParams: () => ({ params: { projectId: mocks.project.id } }),
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: () => ({ project: mocks.project }),
  asAvailableProject: (store: { project: Project } | undefined) => store,
  getProjectSettingsStore: () => mocks.store,
}));

vi.mock('@core/features/projects/contributions/browser/project-live-action-guard', () => ({
  getProjectLiveActionDisabledReason: () => null,
}));

vi.mock('@core/features/projects/contributions/browser/use-confirm-delete-project', () => ({
  useConfirmDeleteProject: () => mocks.confirmDeleteProject,
}));

vi.mock('@core/features/projects/browser/components/settings-view/project-settings-form', () => ({
  ProjectSettingsForm: () => <div data-testid="project-settings-form">Settings Form</div>,
}));

const { SettingsPanel } = await import('./settings-panel');

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('SettingsPanel error and missing-workspace recovery', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.project = {
      type: 'local',
      id: 'project-1',
      name: 'Alpha',
      path: '/projects/alpha',
      baseRef: 'main',
      repositoryWorkspaceId: 'repo-1',
      createdAt: '2026-08-13T00:00:00.000Z',
      updatedAt: '2026-08-13T00:00:00.000Z',
    };
    mocks.store.pageData.loading = false;
    mocks.store.pageData.error =
      'This project’s workspace record is missing from the workspace registry.';
    mocks.store.loadError = { type: 'workspace-not-found', workspaceId: 'repo-1' };
    mocks.store.domains = null;
    mocks.store.durableDomains = null;
    mocks.store.configMigrations = null;
    mocks.store.reattachWorkspace.mockResolvedValue(ok(mocks.project));

    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  function findButton(label: string): HTMLButtonElement | undefined {
    return Array.from(host.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === label
    );
  }

  it('explains the missing workspace record and offers re-attach and remove actions', async () => {
    await act(async () => {
      root.render(<SettingsPanel />);
    });

    expect(host.textContent).toContain('Project workspace record is missing');
    expect(host.textContent).toContain('workspace registry');
    expect(host.textContent).toContain('/projects/alpha');
    expect(findButton('Re-attach to folder')).toBeDefined();
    expect(findButton('Remove project')).toBeDefined();
    expect(findButton('Retry')).toBeUndefined();
  });

  it('re-attaches to the stored folder and shows an inline error if that folder is missing', async () => {
    mocks.store.reattachWorkspace.mockResolvedValueOnce(
      err({
        type: 'path-not-found',
        path: '/projects/alpha',
        message: 'Folder not found: /projects/alpha',
      })
    );

    await act(async () => {
      root.render(<SettingsPanel />);
    });

    await act(async () => {
      findButton('Re-attach to folder')!.click();
    });

    expect(mocks.store.reattachWorkspace).toHaveBeenCalledWith();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      'Folder not found at /projects/alpha'
    );
  });

  it('invokes the project removal confirmation flow from Remove project', async () => {
    await act(async () => {
      root.render(<SettingsPanel />);
    });

    await act(async () => {
      findButton('Remove project')!.click();
    });

    expect(mocks.confirmDeleteProject).toHaveBeenCalledWith({
      projectId: 'project-1',
      projectLabel: 'Alpha',
    });
  });

  it('shows recovery when a refresh after a successful load fails with workspace-not-found, despite stale cached settings', async () => {
    // Successful load: cached domains render the settings form.
    mocks.store.loadError = null;
    mocks.store.pageData.error = undefined;
    mocks.store.domains = {};
    mocks.store.configMigrations = [];

    await act(async () => {
      root.render(<SettingsPanel />);
    });

    expect(host.querySelector('[data-testid="project-settings-form"]')).not.toBeNull();
    expect(host.textContent).not.toContain('Project workspace record is missing');

    // Refresh fails: Resource.load() retains the stale cached domains while
    // the store records the workspace-not-found error. The mock store is not
    // MobX-observable, so remounting emulates the re-render the real store's
    // observable loadError change triggers in the observer.
    mocks.store.loadError = { type: 'workspace-not-found', workspaceId: 'repo-1' };
    mocks.store.pageData.error =
      'This project’s workspace record is missing from the workspace registry.';

    await act(async () => {
      root.render(<SettingsPanel key="after-failed-refresh" />);
    });

    expect(host.textContent).toContain('Project workspace record is missing');
    expect(findButton('Re-attach to folder')).toBeDefined();
    expect(findButton('Remove project')).toBeDefined();
    expect(host.querySelector('[data-testid="project-settings-form"]')).toBeNull();
  });

  it('preserves generic error display and Retry button for non-workspace-not-found errors', async () => {
    mocks.store.loadError = { type: 'error' };
    mocks.store.pageData.error = 'Failed to load project settings';

    await act(async () => {
      root.render(<SettingsPanel />);
    });

    expect(host.textContent).toContain('Could not load project settings');
    expect(host.textContent).toContain('Failed to load project settings');
    expect(findButton('Re-attach to folder')).toBeUndefined();

    await act(async () => {
      findButton('Retry')!.click();
    });

    expect(mocks.store.load).toHaveBeenCalledOnce();
  });
});
