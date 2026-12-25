import type { HostSettings } from '@emdash/core/runtimes/host-settings/api';
import { deferred } from '@emdash/shared/testing';
import { observable, runInAction } from 'mobx';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import '@emdash/ui/style.css';

const mocks = vi.hoisted(() => ({
  settings: { get: (): unknown => undefined },
  update: vi.fn<(patch: unknown) => Promise<void>>(),
  toastError: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toast: { error: mocks.toastError },
}));
vi.mock('../../contributions/app-stores', () => ({
  getMachinesStore: () => ({ connections: [{ id: 'machine-1', syncLocalSettings: false }] }),
}));
vi.mock('../use-host-settings', () => ({
  useHostSettings: () => ({
    settings: mocks.settings.get(),
    parseError: false,
    isLoading: false,
    error: null,
    update: mocks.update,
  }),
}));

const { HostSettingsCard } = await import('./host-settings-card');

describe('HostSettingsCard', () => {
  let host: HTMLDivElement;
  let root: Root;

  // Observable, so that the card re-renders as it does for the live model.
  const settings = observable.box<HostSettings>({}, { deep: false });
  const receive = (next: HostSettings) => flushSync(() => runInAction(() => settings.set(next)));

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.update.mockResolvedValue(undefined);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    mocks.settings = settings;
    receive({ shellSetup: 'nvm use', worktreeRoot: '/old', watcherExclude: ['dist'] });
    flushSync(() => root.render(<HostSettingsCard machineId="machine-1" />));
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  const shellSetup = () => page.getByPlaceholder('source .envrc');
  const worktreeRoot = () => page.getByPlaceholder('~/emdash/worktrees');
  const watcherExclude = () => page.getByPlaceholder('One pattern per line');

  it('keeps typed shell setup when saving fails', async () => {
    mocks.update.mockRejectedValueOnce(new Error('disk full'));
    await userEvent.fill(shellSetup(), 'mise activate');
    // Leaving for another field used to bring the stored text back as well.
    await worktreeRoot().click();

    await vi.waitFor(() => expect(mocks.toastError).toHaveBeenCalledOnce());
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({ shellSetup: 'mise activate' });
    receive({ shellSetup: 'nvm use', worktreeRoot: '/new', watcherExclude: ['dist'] });
    await expect.element(shellSetup()).toHaveValue('mise activate');
    await expect.element(shellSetup()).toBeEnabled();

    // Leaving the field again retries the same text.
    await shellSetup().click();
    await worktreeRoot().click();
    await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));
    receive({ shellSetup: 'mise activate', worktreeRoot: '/new', watcherExclude: ['dist'] });
    await expect.element(shellSetup()).toHaveValue('mise activate');
  });

  it('keeps typed watcher exclusions when saving fails', async () => {
    mocks.update.mockRejectedValueOnce(new Error('disk full'));
    await userEvent.fill(watcherExclude(), 'dist\nbuild');
    await worktreeRoot().click();

    await vi.waitFor(() => expect(mocks.toastError).toHaveBeenCalledOnce());
    await expect.element(watcherExclude()).toHaveValue('dist\nbuild');
  });

  it('does not write back an unedited field after an outside edit', async () => {
    await worktreeRoot().click();
    receive({ shellSetup: 'nvm use', worktreeRoot: '/outside' });
    await expect.element(worktreeRoot()).toHaveValue('/outside');
    await shellSetup().click();

    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('shows outside edits once a save has succeeded', async () => {
    await userEvent.fill(worktreeRoot(), ' /typed ');
    await shellSetup().click();
    await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledWith({ worktreeRoot: '/typed' }));

    receive({ shellSetup: 'nvm use', worktreeRoot: '/outside' });

    await expect.element(worktreeRoot()).toHaveValue('/outside');
  });

  it('keeps text typed while an earlier save is still running', async () => {
    const saving = deferred();
    mocks.update.mockReturnValueOnce(saving.promise);
    await userEvent.fill(worktreeRoot(), '/first');
    await shellSetup().click();
    await userEvent.fill(worktreeRoot(), '/second');

    saving.resolve();
    await saving.promise;
    receive({ worktreeRoot: '/first' });

    await expect.element(worktreeRoot()).toHaveValue('/second');
  });
});
