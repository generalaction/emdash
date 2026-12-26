import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settings = vi.hoisted(() => ({
  value: {} as Record<string, boolean>,
  update: vi.fn(),
  resetField: vi.fn(),
}));

vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({
    value: settings.value,
    isLoading: false,
    isSaving: false,
    isFieldOverridden: (field: string) => field in settings.value,
    update: settings.update,
    resetField: settings.resetField,
  }),
}));

import {
  AutoGenerateTaskNamesRow,
  AutoTrustWorktreesRow,
  CreateBranchAndWorktreeRow,
  DeleteBranchByDefaultRow,
  IncludeIssueContextByDefaultRow,
  PreserveTaskNameCapitalizationRow,
} from './TaskSettingsRows';

describe('task setting rows', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    settings.update.mockReset();
    settings.resetField.mockReset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it.each([
    ['autoGenerateName', AutoGenerateTaskNamesRow],
    ['autoTrustWorktrees', AutoTrustWorktreesRow],
    ['createBranchAndWorktree', CreateBranchAndWorktreeRow],
    ['deleteBranchByDefault', DeleteBranchByDefaultRow],
    ['preserveNameCapitalization', PreserveTaskNameCapitalizationRow],
    ['includeIssueContextByDefault', IncludeIssueContextByDefaultRow],
  ])('shows, updates and resets %s', async (field, Row) => {
    settings.value = { [field]: true };
    await act(async () => root.render(<Row />));

    const toggle = host.querySelector<HTMLElement>('[role="switch"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    await act(async () => toggle.click());
    expect(settings.update.mock.calls.map(([partial]) => partial)).toEqual([{ [field]: false }]);

    await act(async () =>
      host.querySelector<HTMLElement>('[aria-label="Reset to default"]')!.click()
    );
    expect(settings.resetField.mock.calls).toEqual([[field]]);
  });
});
