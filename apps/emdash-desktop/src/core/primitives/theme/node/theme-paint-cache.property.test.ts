// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Theme } from '@core/primitives/app-settings/api';
// This test reads src/renderer/index.html from disk, so it lives in the node surface even though
// the provider under test is browser code (see theme-classes.test.ts).
import { THEME_CLASSES } from '../browser/theme-classes';
import { ThemeProvider, type ThemeProviderProps } from '../browser/theme-provider';

// Law: after any sequence of theme preference changes (light, dark, follow system), loading
// phases and OS colour-scheme flips, the startup paint cache the provider leaves in
// localStorage makes the index.html pre-paint script pick the same theme class the provider
// applies — so the next launch paints in the right theme before React starts.
//
// Guards 36aab35590: the theme was not cached for the pre-paint script, so every launch flashed
// the system theme before the saved one applied.

vi.mock('@emdash/ui/react/primitives', () => ({
  THEME_MANIFEST: [
    { id: 'light', selector: '.emlight' },
    { id: 'dark', selector: '.emdark' },
  ],
  ThemeProvider: ({ children }: { children: React.ReactNode }) => children,
}));

const html = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../../../renderer/index.html'),
  'utf8'
);
// The pre-paint script is the first inline (src-less) script in the document.
const prePaintSource =
  [...new DOMParser().parseFromString(html, 'text/html').scripts].find((script) => !script.src)
    ?.textContent ?? '';
// The inline script is the pre-paint code the renderer ships; it is evaluated as-is.
// oxlint-disable-next-line typescript/no-implied-eval
const runPrePaint = new Function(prePaintSource) as () => void;

let systemDark = false;

function installMatchMedia() {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('dark') ? systemDark : !systemDark,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

function themeClass(): string[] {
  return [...document.documentElement.classList].filter((c) =>
    (THEME_CLASSES as readonly string[]).includes(c)
  );
}

/** Class the pre-paint script would put on a fresh document for the current cache. */
function prePaintClass(): string[] {
  const saved = document.documentElement.className;
  document.documentElement.className = '';
  runPrePaint();
  const picked = themeClass();
  document.documentElement.className = saved;
  return picked;
}

type Step = { theme: Theme; isLoading: boolean; systemDark: boolean };

const step: fc.Arbitrary<Step> = fc.record({
  theme: fc.constantFrom<Theme>('emlight', 'emdark', null),
  isLoading: fc.constantFrom(false, false, true),
  systemDark: fc.boolean(),
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  installMatchMedia();
});

afterEach(() => {
  localStorage.clear();
  document.documentElement.className = '';
});

// Each run mounts React trees; at high run counts this exceeds Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = {
  interruptAfterTimeLimit: Math.floor(timeout * 0.8),
  markInterruptAsFailure: true,
};

describe('theme startup paint cache', () => {
  it(
    'lets the pre-paint script pick the theme the provider applied',
    () => {
      expect(prePaintSource).toContain('localStorage');
      fc.assert(
        fc.property(fc.array(step, { minLength: 1, maxLength: 6 }), (steps) => {
          localStorage.clear();
          document.documentElement.className = '';
          const container = document.createElement('div');
          const root = createRoot(container);
          try {
            for (const s of steps) {
              systemDark = s.systemDark;
              act(() =>
                root.render(
                  createElement(
                    ThemeProvider,
                    // children arrive as the third argument; the props cast only drops that key.
                    {
                      theme: s.theme,
                      isLoading: s.isLoading,
                      onThemeChange: () => {},
                    } as unknown as ThemeProviderProps,
                    null
                  )
                )
              );
              if (s.isLoading) continue;
              const applied = s.theme ?? (s.systemDark ? 'emdark' : 'emlight');
              expect(themeClass()).toEqual([applied]);
              expect(prePaintClass(), `cache ${localStorage.getItem('emdash-theme')}`).toEqual([
                applied,
              ]);
            }
          } finally {
            act(() => root.unmount());
          }
        }),
        interrupt
      );
    },
    timeout
  );
});
