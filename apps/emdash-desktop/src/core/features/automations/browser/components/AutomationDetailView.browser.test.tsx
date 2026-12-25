import { toast } from '@emdash/ui/react/primitives';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeAll, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { Automation } from '@core/primitives/automations/api';
import { AutomationDetailView } from './AutomationDetailView';

const startRun = vi.hoisted(() => vi.fn());

vi.mock('../use-automations', () => ({
  useAutomationTargetAvailability: () => ({ data: { available: true } }),
  useRunAutomationNow: () => ({ mutateAsync: startRun, isPending: false }),
}));
vi.mock('../useAutomationSettingsAutoSave', () => ({
  useAutomationSettingsAutoSave: () => ({ formState: { name: 'Nightly', setName: vi.fn() } }),
}));
vi.mock('./AutomationSettingsFields', () => ({ AutomationSettingsFields: () => null }));
vi.mock('./NextRunBanner', () => ({ NextRunBanner: () => null }));
vi.mock('./RunHistory', () => ({ RunHistory: () => null }));
vi.mock('./sheet-header', () => ({ SheetHeader: () => null }));

const automation = {
  id: 'automation-1',
  name: 'Nightly',
  projectId: 'project-1',
  enabled: true,
  conversationConfig: {},
  triggerConfig: {},
  taskConfig: {},
} as Automation;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

it('failed run now shows an error toast', async () => {
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error');
  startRun.mockRejectedValue(new Error('Host disconnected'));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(<AutomationDetailView automation={automation} onClose={() => {}} />)
    );
    await page.getByRole('button', { name: 'Run now' }).click();

    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledExactlyOnceWith('Could not run automation', {
        description: 'Host disconnected',
      })
    );
    expect(startRun).toHaveBeenCalledWith({
      projectId: 'project-1',
      automationId: 'automation-1',
    });
  } finally {
    notify.mockRestore();
    act(() => root.unmount());
    host.remove();
  }
});
