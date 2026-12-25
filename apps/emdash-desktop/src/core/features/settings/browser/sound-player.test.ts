import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ play: vi.fn(), pause: vi.fn(), startTone: vi.fn() }));

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => ({
    readAudioFileDataUrl: async () => ({ success: true, dataUrl: 'data:audio/wav;base64,AA==' }),
  }),
}));
vi.mock('@core/services/settings/api/client', () => ({ getAppSettingsClient: vi.fn() }));

import { appSettingsMetaQueryKey } from '@core/features/settings/api/browser/app-settings-client';
import { queryClient } from '@core/primitives/query/browser/query-client';
import { getAppSettingsClient } from '@core/services/settings/api/client';
import { initSoundPlayer, soundPlayer } from './sound-player';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'Audio',
    class {
      currentTime = 0;
      addEventListener = vi.fn();
      play = mocks.play;
      pause = mocks.pause;
    }
  );
  vi.stubGlobal(
    'AudioContext',
    class {
      currentTime = 0;
      destination = {};
      createOscillator = () => ({
        frequency: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: mocks.startTone,
        stop: vi.fn(),
      });
      createGain = () => ({
        gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
    }
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('soundPlayer.preview', () => {
  it('falls back when a custom sound cannot play', async () => {
    mocks.play.mockRejectedValue(new DOMException('Unsupported file', 'NotSupportedError'));

    soundPlayer.preview('/sounds/broken.wav');

    // The built-in needs_attention sound is two tones.
    await vi.waitFor(() => expect(mocks.startTone).toHaveBeenCalledTimes(2));
  });

  it('stays silent when a newer preview interrupts the custom sound', async () => {
    let interrupt!: (error: unknown) => void;
    mocks.play.mockReturnValueOnce(new Promise((_, reject) => (interrupt = reject)));
    mocks.play.mockResolvedValue(undefined);

    soundPlayer.preview('/sounds/first.wav');
    await vi.waitFor(() => expect(mocks.play).toHaveBeenCalledTimes(1));
    soundPlayer.preview('/sounds/second.wav');
    interrupt(new DOMException('Interrupted by pause', 'AbortError'));
    await vi.waitFor(() => expect(mocks.play).toHaveBeenCalledTimes(2));

    expect(mocks.startTone).not.toHaveBeenCalled();
  });
});

describe('soundPlayer.play', () => {
  it('follows the notification settings in the settings cache', async () => {
    vi.mocked(getAppSettingsClient).mockReturnValue(new Promise(() => {}));
    mocks.play.mockResolvedValue(undefined);
    initSoundPlayer();

    soundPlayer.play('needs_attention');
    expect(mocks.startTone).toHaveBeenCalledTimes(2);
    expect(mocks.play).not.toHaveBeenCalled();

    queryClient.setQueryData(appSettingsMetaQueryKey('notifications'), {
      value: { customSoundPath: ' /sounds/custom.wav ' },
    });
    soundPlayer.play('needs_attention');

    await vi.waitFor(() => expect(mocks.play).toHaveBeenCalledTimes(1));
    expect(mocks.startTone).toHaveBeenCalledTimes(2);
  });
});
