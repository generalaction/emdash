// After build:storybook, run `pnpm --filter @emdash/ui run test:update-card-layout`.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { preview } from 'vite';

const storyId = 'components-updatecard--in-settings';
const tolerance = 0.5; // CSS pixels; compare the whole run's extrema, not adjacent samples.
const [currentVersion = '1.2.18', version = '1.2.19'] = process.argv.slice(2);
const available = { type: 'update-download-available', version, size: 0 };
const download = { type: 'update-downloading', version };
const idle = { type: 'up-to-date' };
const error = { message: 'Connection lost. Please try again.', details: 'Connection reset.' };
const steps = [
  [idle, 'Check for updates'],
  [{ type: 'checking' }, 'Checking…'],
  [available, 'Download'],
  [download, 'Downloading…'],
  ...Array.from({ length: 101 }, (_, progress) => [
    { ...download, progress },
    `Downloading… ${progress}%`,
  ]),
  [{ type: 'update-install-available' }, 'Restart'],
  [{ type: 'update-installing' }, 'Restarting…'],
  [available, 'Retry download', error],
  [idle, 'Check for updates', error],
];

function measure() {
  const icon = document.querySelector('[data-severity]');
  const row = icon.parentElement;
  const card = row.parentElement;
  const [title, description] = icon.nextElementSibling.children;
  const button = row.querySelector('button').getBoundingClientRect();
  const text = document.createRange();
  text.selectNodeContents(description.firstElementChild ?? description);
  return {
    width: card.offsetWidth,
    card: card.getBoundingClientRect().height,
    row: row.getBoundingClientRect().height,
    lines: new Set([...text.getClientRects()].map((rect) => rect.top)).size,
    button: button.width,
    left: button.left,
    following: document.querySelector('[data-testid="following-setting"]').getBoundingClientRect()
      .top,
    rowTop: row.getBoundingClientRect().top,
    title: title.getBoundingClientRect().height,
    icon: icon.getBoundingClientRect().width,
    iconHeight: icon.getBoundingClientRect().height,
  };
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
// Electron loads Inter Variable in renderer/main.tsx; don't measure a Storybook fallback font.
const inter = await readFile(
  new URL(import.meta.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2')),
  'base64'
);
const failures = [];
const server = await preview({
  configFile: false,
  build: { outDir: 'storybook-static' },
  preview: { host: '127.0.0.1', port: 0 },
});
const origin = server.resolvedUrls.local[0];
try {
  const page = await browser.newPage();
  for (const theme of ['light', 'dark']) {
    for (const dir of ['ltr', 'rtl']) {
      await page.goto(
        `${origin}iframe.html?id=${storyId}&viewMode=story&globals=colorMode:${theme}`
      );
      await page.getByText('Telemetry', { exact: true }).waitFor();
      await page.locator(`html.em${theme}`).waitFor();
      await page.evaluate(
        async ({ inter, dir }) => {
          document.documentElement.dir = dir;
          const font = new FontFace('Inter Variable', `url(data:font/woff2;base64,${inter})`, {
            weight: '100 900',
          });
          document.fonts.add(await font.load());
          await document.fonts.ready;
        },
        { inter, dir }
      );
      for (const width of [700, 1000, 1400, 1920]) {
        await page.setViewportSize({ width, height: 900 });
        const samples = [];
        for (const [status, label, error] of steps) {
          await page.evaluate(
            ({ storyId, currentVersion, status, error }) => {
              window.__STORYBOOK_ADDONS_CHANNEL__.emit('updateStoryArgs', {
                storyId,
                updatedArgs: { currentVersion, status, error },
              });
            },
            { storyId, currentVersion, status, error }
          );
          await page.getByRole('button', { name: label, exact: true }).waitFor();
          await page.getByRole('alert').waitFor({ state: error ? 'visible' : 'detached' });
          const sample = await page.evaluate(measure);
          samples.push({ state: `${label}${error ? ' (error)' : ''}`, ...sample });
        }
        // Emit the initial frame and every transition with a changed measurement.
        const name = `${theme}/${dir}, ${width}px window`;
        console.log(`\n${name}`);
        const keys = Object.keys(samples[0]);
        console.log(keys.join('\t'));
        for (const [i, sample] of samples.entries()) {
          if (!i || keys.some((k) => k !== 'state' && sample[k] !== samples[i - 1][k])) {
            console.log(keys.map((k) => sample[k]).join('\t'));
          }
        }
        for (const field of [
          'card',
          'row',
          'left',
          'button',
          'following',
          'rowTop',
          'title',
          'icon',
          'iconHeight',
        ]) {
          // A new error panel can grow the card and move the next setting, but not the row.
          const rows = field === 'card' || field === 'following' ? samples.slice(0, -2) : samples;
          const values = rows.map((s) => s[field]);
          const delta = Math.max(...values) - Math.min(...values);
          if (delta > tolerance) failures.push(`${name}: ${field} shifted ${delta}px`);
        }
      }
    }
  }
} finally {
  await browser.close();
  await server.close();
}
assert.equal(failures.length, 0, failures.join('\n'));
