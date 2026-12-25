import type * as primitives from '@emdash/ui/react/primitives';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { PreviewServer } from '@core/primitives/preview-servers/api';

const mocks = vi.hoisted(() => ({ toastError: vi.fn(), restart: vi.fn(), stop: vi.fn() }));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<typeof primitives>()),
  toast: Object.assign(vi.fn(), { error: mocks.toastError }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({ projectId: 'project-1' }),
  usePreviewServers: () => ({ restart: mocks.restart, stop: mocks.stop }),
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => null },
}));
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  copyTextToClipboard: vi.fn(),
  openExternal: vi.fn(),
}));

import { PreviewServerPill } from './preview-server-pill';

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

const server = {
  kind: 'forwarded',
  id: 'forwarded-1',
  projectId: 'project-1',
  workspaceId: 'workspace-1',
  source: { kind: 'manual' },
  protocol: 'http:',
  connectionId: 'ssh-1',
  remotePort: 3000,
  localPort: 6100,
  urlPath: '/',
  status: { kind: 'ready' },
} as PreviewServer;

it.each([
  ['stop', 'Stop', 'Could not stop preview'],
  ['restart', 'Restart Forward', 'Could not restart forward'],
] as const)('%s failure shows a toast', async (action, label, title) => {
  mocks[action].mockRejectedValueOnce(new Error('tunnel gone'));
  await act(async () => root.render(<PreviewServerPill server={server} />));
  await act(async () => host.querySelector<HTMLButtonElement>('button')!.click());
  const item = await vi.waitFor(() => {
    const found = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (candidate) => candidate.textContent?.trim() === label
    );
    expect(found).toBeDefined();
    return found!;
  });
  await act(async () => item.click());

  expect(mocks[action]).toHaveBeenCalledWith('forwarded-1');
  await vi.waitFor(() =>
    expect(mocks.toastError).toHaveBeenCalledWith(title, { description: 'tunnel gone' })
  );
});
