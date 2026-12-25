import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import { toast } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { SkillsPanel } from './SkillsPanel';

const client = vi.hoisted(() => ({ openIn: vi.fn(), getPlatform: vi.fn() }));
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  getHostClient: async () => client,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));
vi.mock('@core/features/skills/browser/components/useSkills', () => ({ useSkills: () => ({}) }));
vi.mock('@core/features/skills/browser/components/SkillsToolbar', () => ({
  SkillsToolbar: () => null,
}));
// The detail dialog shows its Open button only when it is given `onOpenTerminal`.
vi.mock('@core/features/skills/browser/components/SkillsList', () => ({
  SkillsList: ({ onOpenTerminal }: { onOpenTerminal?: (path: string) => void }) =>
    onOpenTerminal ? (
      <button onClick={() => onOpenTerminal('/skills/figma')}>Open</button>
    ) : (
      <p>Opening is not supported</p>
    ),
}));

const remoteHost = hostRef('remote', 'ssh-1');

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('SkillsPanel Open', () => {
  let host: HTMLDivElement;
  let root: Root;
  let notify: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    client.openIn.mockReset().mockResolvedValue({ success: true });
    client.getPlatform.mockReset().mockResolvedValue('linux');
    notify = vi.spyOn(toast, 'error').mockReturnValue('error');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    notify.mockRestore();
  });
  const render = (target: HostRef) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <SkillsPanel host={target} />
        </QueryClientProvider>
      )
    );

  it.each([
    ['refused', () => client.openIn.mockResolvedValue({ success: false, error: 'No terminal' })],
    ['failed', () => client.openIn.mockRejectedValue(new Error('No terminal'))],
  ])('Open reports a %s launch', async (_, fail) => {
    fail();
    await render(LOCAL_HOST_REF);
    await page.getByRole('button', { name: 'Open' }).click();

    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledExactlyOnceWith('Could not open the skill folder', {
        description: 'No terminal',
      })
    );
  });

  it('hides Open for a remote skill where no remote terminal is supported', async () => {
    await render(remoteHost);
    await expect.element(page.getByText('Opening is not supported')).toBeVisible();
  });

  it('opens a remote skill on macOS', async () => {
    client.getPlatform.mockResolvedValue('darwin');
    await render(remoteHost);
    await page.getByRole('button', { name: 'Open' }).click();

    await vi.waitFor(() =>
      expect(client.openIn).toHaveBeenCalledWith({
        app: 'terminal',
        path: '/skills/figma',
        isRemote: true,
        sshConnectionId: 'ssh-1',
      })
    );
    expect(notify).not.toHaveBeenCalled();
  });
});
