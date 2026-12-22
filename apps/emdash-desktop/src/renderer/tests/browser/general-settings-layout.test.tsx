import '@emdash/ui/style.css';
import '@fontsource-variable/inter/index.css';
import { observable, runInAction } from 'mobx';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { SettingsPage } from '@core/features/settings/browser/components/SettingsPage';
import { GeneralSettingsPage } from '@core/features/settings/browser/pages/general-settings-page';
import '@renderer/index.css';
import type { SettingsPageTab } from '@core/features/settings/contributions/views';
import { ThemeProvider } from '@core/primitives/theme/browser';

const update = observable({
  currentVersion: '1.2.9',
  availableVersion: '1.2.10',
  state: { status: 'idle', progress: { percent: 100 } },
});
vi.mock('@core/features/updates/contributions/app-stores', () => ({
  getUpdateStore: () => update,
}));
vi.mock('@core/primitives/telemetry/browser/useTelemetryConsent', () => ({
  useTelemetryConsent: () => ({ prefEnabled: false, envDisabled: true, hasKeyAndHost: false }),
}));
vi.mock('@core/primitives/telemetry/browser/telemetry-client', () => ({
  captureTelemetry: vi.fn(),
}));
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  openExternal: vi.fn(),
  getHostClient: vi.fn(),
}));
vi.mock('@core/features/settings/browser/components/AccountTab', () => ({
  AccountTab: () => <p>Emdash Account</p>,
}));
vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ isFieldOverridden: () => false }),
}));
vi.mock('@core/features/settings/browser/components/TaskSettingsRows', () => ({
  AutoGenerateTaskNamesRow: () => null,
  AutoTrustWorktreesRow: () => null,
  CreateBranchAndWorktreeRow: () => null,
  DeleteBranchByDefaultRow: () => null,
  EnableTmuxRow: () => null,
  IncludeIssueContextByDefaultRow: () => null,
  PreserveTaskNameCapitalizationRow: () => null,
}));
vi.mock('@core/manifests/browser/settings-page-contributions', async () => {
  const { settingsPageTabSchema } = await import('@core/features/settings/contributions/views');
  const ids = settingsPageTabSchema.options.filter((id) => id !== 'docs');
  return {
    settingsPageContributions: ids.map((id) => ({
      id,
      label: id === 'general' ? 'General' : id,
      component: id === 'general' ? () => <GeneralSettingsPage /> : () => <h2>{id}</h2>,
    })),
  };
});

function Fixture() {
  const [tab, setTab] = useState<SettingsPageTab>('general');
  return (
    <ThemeProvider theme="emlight" onThemeChange={vi.fn()}>
      <SettingsPage
        tab={tab}
        onTabChange={setTab}
        openDetail={vi.fn()}
        closeDetail={vi.fn()}
        setDetailPath={vi.fn()}
      />
    </ThemeProvider>
  );
}

it('keeps General actions readable and reachable in a narrow Settings pane', async () => {
  await page.viewport(1000, 400);
  const host = document.body.appendChild(document.createElement('div'));
  host.style.cssText = 'display:flex;width:392px;height:400px';
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<Fixture />));
    await document.fonts.load('13px "Inter Variable"');
    await document.fonts.ready;
    const action = page.getByRole('button', { name: 'Check for updates' }).element();
    const link = page.getByRole('button', { name: 'Telemetry information' }).element();
    const field = link.closest('[data-slot="field"]')!;
    const section = field.closest('section')!;
    const scroll = Array.from(host.querySelectorAll('div')).find(
      (node) => node.contains(field) && getComputedStyle(node).overflowY === 'auto'
    )!;
    expect(scroll.scrollWidth).toBe(scroll.clientWidth);
    const text = field.querySelector('[data-slot="field-content"]')!.getBoundingClientRect();
    expect(link.getBoundingClientRect().right).toBeLessThanOrEqual(text.right);
    const control = field.querySelector('[data-slot="field-control-slot"]')!;
    expect(control.getBoundingClientRect().left).toBeGreaterThan(text.right);
    const scrolledY = (node: Element) => node.getBoundingClientRect().top + scroll.scrollTop;
    const y = scrolledY(field);
    const nextY = scrolledY(section.nextElementSibling!);
    const height = action.getBoundingClientRect().height;
    expect(height).toBeLessThanOrEqual(28);
    for (const target of [action, link]) {
      scroll.scrollTop += target.getBoundingClientRect().top - 230;
      const rect = target.getBoundingClientRect();
      expect(
        target.contains(document.elementFromPoint(rect.right - 3, rect.y + rect.height / 2))
      ).toBe(true);
    }
    for (const percent of [0, 99, 100]) {
      flushSync(() =>
        runInAction(() => {
          update.state = { status: 'downloading', progress: { percent } };
        })
      );
      const progress = page.getByRole('button', { name: /Downloading/ }).element();
      expect(progress.textContent).toBe(`Downloading… ${percent}%`);
      const range = document.createRange();
      range.selectNodeContents(progress);
      expect(range.getBoundingClientRect().height).toBeLessThanOrEqual(height);
      expect(Math.abs(scrolledY(field) - y)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(scrolledY(section.nextElementSibling!) - nextY)).toBeLessThanOrEqual(0.5);
    }
    const trigger = page.getByRole('button', { name: 'Settings page, General' });
    await trigger.click();
    const selected = page.getByRole('menuitem', { name: 'General' });
    await expect.element(selected).toHaveAttribute('aria-current', 'page');
    // A DOM hit alone cannot detect Electron dragging the heading under the portal.
    for (const target of [page.getByRole('menu'), selected]) {
      expect(getComputedStyle(target.element()).getPropertyValue('app-region')).toBe('no-drag');
    }
    await page.getByRole('menuitem', { name: 'browser' }).click();
    await expect.element(page.getByRole('heading', { name: 'browser' })).toBeVisible();
    const search = page.getByRole('searchbox', { name: 'Search settings' });
    await search.fill('telemetry');
    await expect.element(trigger).toBeVisible();
    host.style.width = '800px';
    await expect.element(search).toHaveFocus();
    await expect.element(page.getByRole('navigation')).toBeVisible();
    await expect
      .element(page.getByRole('button', { name: /General/ }))
      .toHaveAttribute('aria-current', 'page');

    host.style.width = '490px';
    await trigger.click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    host.style.width = '720px';
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    await expect.element(search).toHaveFocus();
    await expect.element(search).toHaveValue('telemetry');
    await search.fill('');
    await page.getByRole('button', { name: 'browser', exact: true }).click();
    await expect.element(page.getByRole('heading', { name: 'browser' })).toBeVisible();
  } finally {
    flushSync(() => root.unmount());
    host.remove();
  }
});
