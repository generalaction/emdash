import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

const mocks = vi.hoisted(() => ({ disabledReason: null as string | null }));

vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({ projectId: 'project-1' }),
  usePreviewServers: () => ({ forwardManual: vi.fn() }),
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => mocks.disabledReason },
}));

import { ManualForwardButton } from './manual-forward-button';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mocks.disabledReason = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const dialog = () => document.body.querySelector('[role="dialog"]');
// A new key would remount it; a changed prop only rerenders the observer.
const Button = ManualForwardButton as React.ComponentType<{ rerender?: number }>;

it('dialog closes with Escape after host becomes unavailable', async () => {
  await act(async () => root.render(<Button rerender={1} />));
  await act(async () => host.querySelector<HTMLButtonElement>('button')!.click());
  await vi.waitFor(() => expect(dialog()).not.toBeNull());

  mocks.disabledReason = 'Host is offline.';
  await act(async () => root.render(<Button rerender={2} />));
  expect(dialog()).not.toBeNull();
  await act(async () => userEvent.keyboard('{Escape}'));

  await vi.waitFor(() => expect(dialog()).toBeNull());
});
