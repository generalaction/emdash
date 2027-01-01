import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { CreationStatus } from '@core/features/projects/api/browser/stores/project';

const mocks = vi.hoisted(() => ({ creation: undefined as unknown }));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: vi.fn() }),
  useWorkspaceSlots: () => ({ currentView: 'home' }),
  useViewParams: () => undefined,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectStore: () => ({
    state: 'unregistered',
    name: 'My project',
    data: null,
    creation: mocks.creation,
  }),
  getProjectHostAccess: () => undefined,
  getProjectManagerStore: () => ({}),
  projectViewKind: () => 'creating',
}));
vi.mock('@core/features/projects/contributions/browser/use-confirm-delete-project', () => ({
  useConfirmDeleteProject: () => vi.fn(),
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => undefined,
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  taskHostActionAvailability: () => ({ kind: 'enabled' }),
}));
vi.mock('@core/features/workbench/contributions/browser/app-stores', () => ({
  getSidebarStore: () => ({
    expandedProjectIds: new Set(),
    groupIdForProject: () => null,
    groupTree: [],
    groupDepth: () => 0,
    moveProjectToGroup: () => {},
  }),
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({ projectAvailabilityUi: {} }));
vi.mock('@core/primitives/keybindings/browser/shortcut', () => ({ BoundShortcut: () => null }));

import { SidebarProjectItem } from './project-item';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render(creation: CreationStatus) {
  mocks.creation = creation;
  await act(async () => root.render(<SidebarProjectItem projectId="project-1" />));
}

it('failed project shows error icon', async () => {
  await render({ kind: 'failed', stage: 'cloning', message: 'no access' });
  expect(host.querySelector('.animate-spin')).toBeNull();
  expect(host.querySelector('button[aria-label="Failed"] svg')).not.toBeNull();
  // The status is one button, not a button inside the tooltip's button.
  expect(host.querySelector('button button')).toBeNull();
});

it('running creation shows a spinner named after its stage', async () => {
  await render({ kind: 'running', stage: 'cloning' });
  expect(host.querySelector('button[aria-label="Cloning…"] .animate-spin')).not.toBeNull();
});
