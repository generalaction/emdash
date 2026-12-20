import '@emdash/ui/style.css';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LegacyMsiNotice,
  LEGACY_MSI_NOTICE_DISMISSED,
} from '@renderer/app/legacy-msi-notice';

const mocks = vi.hoisted(() => ({
  getPlatform: vi.fn<() => Promise<string>>(),
  checkLegacyMsiInstall: vi.fn<() => Promise<boolean>>(),
}));

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => mocks,
}));

describe('LegacyMsiNotice', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.removeItem(LEGACY_MSI_NOTICE_DISMISSED);
    mocks.getPlatform.mockResolvedValue('win32');
    mocks.checkLegacyMsiInstall.mockResolvedValue(true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('shows the warning and persists dismissal', async () => {
    await act(async () => root.render(<LegacyMsiNotice />));
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
    expect(host.textContent).toContain('Do not uninstall');
    expect(host.textContent).toContain('emdash-x64.exe');

    await act(async () =>
      (host.querySelector('button[aria-label="Dismiss"]') as HTMLButtonElement | null)?.click()
    );
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(localStorage.getItem(LEGACY_MSI_NOTICE_DISMISSED)).toBe('true');
  });

  it('does not query the registry off Windows', async () => {
    mocks.getPlatform.mockResolvedValue('linux');
    await act(async () => root.render(<LegacyMsiNotice />));
    await vi.waitFor(() => expect(mocks.getPlatform).toHaveBeenCalledOnce());
    expect(mocks.checkLegacyMsiInstall).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('does not show a warning when detection is negative', async () => {
    mocks.checkLegacyMsiInstall.mockResolvedValue(false);
    await act(async () => root.render(<LegacyMsiNotice />));
    await vi.waitFor(() => expect(mocks.checkLegacyMsiInstall).toHaveBeenCalledOnce());
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('does not query after dismissal has been persisted', async () => {
    localStorage.setItem(LEGACY_MSI_NOTICE_DISMISSED, 'true');
    await act(async () => root.render(<LegacyMsiNotice />));
    expect(mocks.getPlatform).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
