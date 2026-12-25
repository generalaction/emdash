// Exhaustive over the automations query states (loading, failed, empty, populated): the page
// shows the template gallery only for a loaded, empty list, and a failed load shows the
// error with its message instead.
//
// Guards 2f0f837a1f: a failed initial load was routed to the template gallery (the empty
// state), so a broken runtime looked like "you have no automations yet".
import { toast } from '@emdash/ui/react/primitives';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Automation } from '@core/primitives/automations/api';
import { AutomationsView } from './AutomationsView';

const query = vi.hoisted(() => ({
  current: {} as {
    data: Automation[] | undefined;
    isLoading: boolean;
    isPending: boolean;
    isError: boolean;
    error: unknown;
  },
}));

const updateAutomation = vi.hoisted(() => vi.fn());

vi.mock('../use-automations', () => ({
  useAutomations: () => query.current,
  useUpdateAutomation: () => ({ mutateAsync: updateAutomation }),
  useDeleteAutomation: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));
vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: vi.fn() }),
  useCurrentViewParams: () => ({ params: {}, setParams: vi.fn() }),
}));
vi.mock('@core/primitives/keybindings/browser', () => ({
  useSearchFocusHotkeys: () => ({ current: null }),
}));
vi.mock('@core/features/automations/contributions/views', () => ({
  automationsViewDef: (params: unknown) => params,
}));
vi.mock('./AutomationTemplatesEmptyState', () => ({
  AutomationTemplatesEmptyState: () => <div data-testid="template-gallery" />,
}));
vi.mock('./AutomationRow', () => ({
  AutomationRow: ({
    automation,
    onToggleEnabled,
  }: {
    automation: Automation;
    onToggleEnabled?: (enabled: boolean) => void;
  }) => (
    <div>
      {automation.name}
      <button
        role="switch"
        aria-checked={automation.enabled}
        onClick={() => onToggleEnabled?.(!automation.enabled)}
      />
    </div>
  ),
}));
vi.mock('./AutomationDetailView', () => ({ AutomationDetailView: () => null }));
vi.mock('./CreateAutomationView', () => ({ CreateAutomationView: () => null }));

const STATES = {
  loading: { data: undefined, isLoading: true, isPending: true, isError: false, error: null },
  failed: {
    data: undefined,
    isLoading: false,
    isPending: false,
    isError: true,
    error: new Error('runtime unreachable'),
  },
  empty: { data: [], isLoading: false, isPending: false, isError: false, error: null },
  populated: {
    data: [{ id: 'a1', name: 'Nightly triage', enabled: true } as Automation],
    isLoading: false,
    isPending: false,
    isError: false,
    error: null,
  },
} as const;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

async function renderIn(state: keyof typeof STATES): Promise<HTMLElement> {
  query.current = { ...STATES[state], data: STATES[state].data as Automation[] | undefined };
  const host = document.createElement('div');
  host.style.height = '800px';
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<AutomationsView />));
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  return host;
}

describe('AutomationsView query states (exhaustive)', () => {
  it.each(Object.keys(STATES) as Array<keyof typeof STATES>)('%s', async (state) => {
    const host = await renderIn(state);
    const gallery = host.querySelector('[data-testid="template-gallery"]') !== null;
    expect(gallery).toBe(state === 'empty');
    expect(host.textContent?.includes('Could not load automations.')).toBe(state === 'failed');
    if (state === 'failed') expect(host.textContent).toContain('runtime unreachable');
  });
});

it('failed pause shows an error toast', async () => {
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error');
  updateAutomation.mockRejectedValue(new Error('Host disconnected'));
  try {
    const host = await renderIn('populated');
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    await act(async () => toggle.click());

    expect(updateAutomation).toHaveBeenCalledWith({ id: 'a1', patch: { enabled: false } });
    expect(notify).toHaveBeenCalledExactlyOnceWith('Could not pause automation', {
      description: 'Host disconnected',
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  } finally {
    notify.mockRestore();
  }
});
