import { ThemeProvider } from '@emdash/ui/react/primitives';
import '@emdash/ui/style.css';
import '@fontsource-variable/inter/index.css';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { page } from 'vitest/browser';
import {
  getUpdateStore,
  updateAppStoreContributions,
} from '@core/features/updates/contributions/app-stores';
import { createAppScope, resetAppScope } from '@core/primitives/scoped-stores/browser';
import { UpdateCard } from './UpdateCard';

type UpdateState = ReturnType<typeof getUpdateStore>['state'];
const sequence: [UpdateState, string][] = [
  [{ status: 'idle' }, 'Check for updates'],
  [{ status: 'checking' }, 'Checking…'],
  [{ status: 'available' }, 'Download'],
  [{ status: 'downloading' }, 'Downloading…'],
  ...Array.from({ length: 101 }, (_, percent): [UpdateState, string] => [
    { status: 'downloading', progress: { percent } },
    `Downloading… ${percent}%`,
  ]),
  [{ status: 'downloaded' }, 'Restart'],
  [{ status: 'installing' }, 'Restarting…'],
];

const spread = (values: number[]) => Math.max(...values) - Math.min(...values);

it.each([690, 420, 115])('keeps Settings in place during an update at %i px', async (width) => {
  const host = document.createElement('div');
  host.style.cssText = `width:${width}px; font-family:var(--em-font-sans); line-height:1.5`;
  // At 100% zoom, integer-rounded font metrics can mask the 3ch vs. tabular "100" mismatch.
  if (width === 115) host.style.zoom = '1.25';
  document.body.append(host);
  const root = createRoot(host);
  try {
    // Construct the real store but don't activate the Wire updater in a browser test.
    createAppScope(updateAppStoreContributions.map(({ token, create }) => ({ token, create })));
    const store = getUpdateStore();
    store.currentVersion = '1.2.18';
    store.availableVersion = '1.2.19';
    flushSync(() =>
      root.render(
        <ThemeProvider theme="light">
          <UpdateCard />
          <div>Telemetry</div>
        </ThemeProvider>
      )
    );
    await document.fonts.load('13px "Inter Variable"');
    const card = host.firstElementChild!;
    const row = card.firstElementChild!;
    const following = host.lastElementChild!;
    const samples = [];
    for (const [state, label] of sequence) {
      flushSync(() => store.setState(state));
      const button = row.querySelector('button')!;
      expect(button.textContent).toBe(label);
      if (width === 115 && label === 'Downloading… 100%') {
        const digits = document.createRange();
        digits.selectNodeContents(page.getByText('100', { exact: true }).element());
        expect(digits.getClientRects()).toHaveLength(1);
      }
      samples.push({
        label,
        height: card.getBoundingClientRect().height,
        rowTop: row.getBoundingClientRect().top,
        textWidth: row.children[1].getBoundingClientRect().width,
        followingTop: following.getBoundingClientRect().top,
        buttonWidth: button.getBoundingClientRect().width,
      });
    }
    for (const field of ['height', 'rowTop', 'textWidth', 'followingTop'] as const) {
      expect.soft(spread(samples.map((s) => s[field])), field).toBeLessThanOrEqual(0.5);
    }
    const percentages = samples.filter((s) => s.label.endsWith('%'));
    expect
      .soft(spread(percentages.map((s) => s.buttonWidth)), 'percentage width')
      .toBeLessThanOrEqual(0.5);
    expect(samples.find((s) => s.label === 'Restart')!.buttonWidth).toBeLessThan(
      samples.find((s) => s.label === 'Download')!.buttonWidth
    );
    if (width === 690) expect(samples[0].height).toBeCloseTo(60.5);
  } finally {
    flushSync(() => root.unmount());
    resetAppScope();
    host.remove();
  }
});
