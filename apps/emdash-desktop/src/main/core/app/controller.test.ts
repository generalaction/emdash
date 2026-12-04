import type * as Os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof Os>()),
  arch: () => 'x64',
  release: () => '6.8.0-45-generic',
  version: () => '#45-Ubuntu SMP PREEMPT_DYNAMIC Fri Aug 30 12:02:04 UTC 2024',
}));
vi.mock('@main/bootstrap/shutdown', () => ({
  ackShutdownFlush: vi.fn(),
  markShutdownReady: vi.fn(),
  resolveQuitConfirmation: vi.fn(),
}));
vi.mock('@main/core/app/persist-terminal-attachment', () => ({
  cleanupExpiredDroppedBlobs: vi.fn(async () => {}),
  persistClipboardImagePath: vi.fn(),
  persistDroppedBlobBytes: vi.fn(),
}));
vi.mock('@main/core/app/submit-feedback', () => ({ submitFeedbackToRelay: vi.fn() }));
vi.mock('@main/host/file-logger', () => ({ getDiagnosticLogAttachment: vi.fn() }));
vi.mock('@main/host/menu', () => ({ setApplicationMenuKeybindings: vi.fn() }));
vi.mock('@main/lib/logger', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@main/lib/telemetry', () => ({ telemetryService: {} }));
vi.mock('./service', () => ({ appService: {} }));

const { appOperations } = await import('./controller');

const originalPlatform = process.platform;

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform });
});

describe('getPlatformDisplayName', () => {
  // f051d57ab2: feedback reported Linux as the raw kernel build string
  // (`os.version()`), with no "Linux" label and no kernel release.
  it('labels Linux with its kernel release and architecture', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    await expect(appOperations.getPlatformDisplayName()).resolves.toBe(
      'Linux 6.8.0-45-generic (x64)'
    );
  });

  it('labels Windows with its release and architecture', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await expect(appOperations.getPlatformDisplayName()).resolves.toBe(
      'Windows 6.8.0-45-generic (x64)'
    );
  });
});
