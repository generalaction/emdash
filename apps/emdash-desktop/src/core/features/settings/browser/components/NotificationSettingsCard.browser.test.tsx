import '@emdash/ui/style.css';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { initSoundPlayer, soundPlayer } from '@core/features/settings/browser/sound-player';
import { queryClient } from '@core/primitives/query/browser/query-client';
import NotificationSettingsCard from './NotificationSettingsCard';

const defaults: Record<string, unknown> = {
  enabled: true,
  sound: true,
  customSoundPath: '',
  osNotifications: true,
  soundFocusMode: 'always',
};
const mocks = vi.hoisted(() => ({
  overrides: {} as Record<string, unknown>,
  resetField: vi.fn(),
  readAudioFile: vi.fn(),
}));

vi.mock('@core/services/settings/api/client', () => ({
  getAppSettingsClient: async () => ({
    getWithMeta: async () => ({
      value: { ...defaults, ...mocks.overrides },
      defaults,
      overrides: { ...mocks.overrides },
    }),
    update: async ({ value }: { value: Record<string, unknown> }) => {
      mocks.overrides = Object.fromEntries(
        Object.entries(value).filter(([field, next]) => next !== defaults[field])
      );
    },
    resetField: async ({ field }: { field: string }) => {
      mocks.resetField(field);
      delete mocks.overrides[field];
    },
  }),
}));
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => ({
    openSelectAudioFileDialog: async () => 'C:\\sounds\\done.wav',
    readAudioFileDataUrl: mocks.readAudioFile,
  }),
}));

beforeEach(() => {
  mocks.overrides = {};
  mocks.resetField.mockReset();
  mocks.readAudioFile.mockReset().mockResolvedValue({ success: false, error: 'not found' });
  queryClient.clear();
});

afterEach(async () => {
  await cleanup();
  queryClient.clear();
});

const renderCard = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <NotificationSettingsCard />
    </QueryClientProvider>
  );

it('shows the chosen sound by file name, and the sound player follows choosing and resetting it', async () => {
  initSoundPlayer();
  await renderCard();

  await page.getByRole('button', { name: 'Choose custom sound' }).click();
  await expect
    .element(page.getByRole('button', { name: 'Change custom sound' }))
    .toHaveTextContent(/^done\.wav$/);
  soundPlayer.play('needs_attention');
  await expect
    .poll(() => mocks.readAudioFile.mock.calls)
    .toEqual([[{ filePath: 'C:\\sounds\\done.wav' }]]);

  await page.getByRole('button', { name: 'Reset to default' }).click();
  await expect
    .element(page.getByRole('button', { name: 'Choose custom sound' }))
    .toHaveTextContent('Choose file…');
  soundPlayer.play('needs_attention');
  // A custom sound would be read again, because the failed read above was not cached.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(mocks.readAudioFile).toHaveBeenCalledTimes(1);
});

it('saves and resets each of the other settings', async () => {
  await renderCard();

  await page.getByRole('combobox').click();
  await page.getByRole('option', { name: 'Only when unfocused' }).click();
  await expect.poll(() => mocks.overrides).toEqual({ soundFocusMode: 'unfocused' });
  const expected: Record<string, unknown> = { soundFocusMode: 'unfocused' };
  // "Notifications" goes last: switching it off blocks the rows below it.
  for (const [name, field] of [
    ['Sound', 'sound'],
    ['OS notifications', 'osNotifications'],
    ['Notifications', 'enabled'],
  ]) {
    await page.getByRole('switch', { name, exact: true }).click();
    expected[field] = false;
    await expect.poll(() => mocks.overrides).toEqual(expected);
  }

  const resetButtons = page.getByRole('button', { name: 'Reset to default' });
  for (let left = 4; left > 0; left--) {
    await expect.poll(() => resetButtons.elements().length).toBe(left);
    await resetButtons.first().click();
  }
  await expect
    .poll(() => mocks.resetField.mock.calls.flat())
    .toEqual(['enabled', 'sound', 'soundFocusMode', 'osNotifications']);
});
