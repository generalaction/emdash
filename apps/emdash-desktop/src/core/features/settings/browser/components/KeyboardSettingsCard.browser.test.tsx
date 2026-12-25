import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { keybindingService } from '@core/primitives/keybindings/browser';
import { queryClient } from '@core/primitives/query/browser/query-client';
import KeyboardSettingsCard from './KeyboardSettingsCard';

const mocks = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  getWithMeta: vi.fn(),
  update: vi.fn(),
  resetField: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toast: mocks.toast,
}));
vi.mock('@core/services/settings/api/client', () => ({
  getAppSettingsClient: async () => ({
    getWithMeta: mocks.getWithMeta,
    update: mocks.update,
    resetField: mocks.resetField,
  }),
}));

const entry = keybindingService.settingsEntries()[0]!.entries[0]!;

function storeKeyboard(value: Record<string, unknown>) {
  mocks.getWithMeta.mockResolvedValue({ value, defaults: {}, overrides: value });
}

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  storeKeyboard({});
  mocks.update.mockResolvedValue(undefined);
  mocks.resetField.mockResolvedValue(undefined);
});

afterEach(async () => {
  await cleanup();
  queryClient.clear();
});

async function renderFirstRow() {
  const { container } = await render(
    <QueryClientProvider client={queryClient}>
      <KeyboardSettingsCard />
    </QueryClientProvider>
  );
  const row = container.querySelector<HTMLElement>('[class*="group/shortcut"]')!;
  const recordButton = () => [...row.querySelectorAll('button')].at(-1)!;
  await expect.poll(() => recordButton().disabled).toBe(false);
  return { container, row, recordButton };
}

async function recordShortcut({ row, recordButton }: Awaited<ReturnType<typeof renderFirstRow>>) {
  recordButton().click();
  await expect.poll(() => row.textContent).toContain('Press keys...');
  window.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: '(',
      code: 'Digit9',
      ctrlKey: true,
      altKey: true,
      shiftKey: true,
      cancelable: true,
    })
  );
  await expect.poll(() => mocks.update.mock.calls.length).toBe(1);
}

describe('KeyboardSettingsCard', () => {
  it('reports a failed shortcut save', async () => {
    mocks.update.mockRejectedValue(new Error('disk full'));
    await recordShortcut(await renderFirstRow());

    await expect
      .poll(() => mocks.toast.error.mock.calls)
      .toEqual([['Unable to save shortcut', { description: 'disk full' }]]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('confirms a shortcut only after it is saved', async () => {
    let finishSave!: () => void;
    mocks.update.mockReturnValue(new Promise<void>((resolve) => (finishSave = resolve)));
    await recordShortcut(await renderFirstRow());
    expect(mocks.toast).not.toHaveBeenCalled();

    finishSave();

    await expect
      .poll(() => mocks.toast.mock.calls.map(([title]) => title))
      .toEqual(['Shortcut updated']);
  });

  it('reports a failed shortcut removal', async () => {
    mocks.update.mockRejectedValue(new Error('disk full'));
    const { row } = await renderFirstRow();

    row.querySelector<HTMLElement>('[aria-label="Remove shortcut"]')!.click();

    await expect.poll(() => mocks.toast.error.mock.calls.length).toBe(1);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('does not nest the reset and remove buttons', async () => {
    storeKeyboard({ [entry.binding.settingsKey]: 'Mod+Shift+9' });
    const { container } = await renderFirstRow();
    await expect
      .poll(() => container.querySelector('[aria-label="Reset to default"]'))
      .not.toBeNull();
    expect(container.querySelector('button button')).toBeNull();
  });

  it('reports a failed shortcut reset', async () => {
    storeKeyboard({ [entry.binding.settingsKey]: null });
    mocks.resetField.mockRejectedValue(new Error('disk full'));
    const { row } = await renderFirstRow();

    row.querySelector<HTMLElement>('[aria-label="Reset to default"]')!.click();

    await expect.poll(() => mocks.toast.error.mock.calls.length).toBe(1);
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});
