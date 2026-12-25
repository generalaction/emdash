import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { initSoundPlayer, soundPlayer } from '@core/features/settings/browser/sound-player';
import { queryClient } from '@core/primitives/query/browser/query-client';
import NotificationSettingsCard from './NotificationSettingsCard';

const defaults = {
  enabled: true,
  sound: true,
  customSoundPath: '',
  osNotifications: true,
  soundFocusMode: 'always',
};
const mocks = vi.hoisted(() => ({
  overrides: {} as Record<string, unknown>,
  readAudioFile: vi.fn(),
}));

vi.mock('@core/services/settings/api/client', () => ({
  getAppSettingsClient: async () => ({
    getWithMeta: async () => ({
      value: { ...defaults, ...mocks.overrides },
      defaults,
      overrides: { ...mocks.overrides },
    }),
    update: async ({ value }: { value: { customSoundPath: string } }) => {
      mocks.overrides = { customSoundPath: value.customSoundPath };
    },
    resetField: async ({ field }: { field: string }) => {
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
  mocks.readAudioFile.mockReset().mockResolvedValue({ success: false, error: 'not found' });
  queryClient.clear();
});

afterEach(async () => {
  await cleanup();
  queryClient.clear();
});

it('shows the chosen sound by file name, and the sound player follows choosing and resetting it', async () => {
  initSoundPlayer();
  await render(
    <QueryClientProvider client={queryClient}>
      <NotificationSettingsCard />
    </QueryClientProvider>
  );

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
