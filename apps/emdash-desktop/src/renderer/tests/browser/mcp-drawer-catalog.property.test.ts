/**
 * Property test for adding an MCP server from the catalog (browser project; it needs real
 * elements, so it renders with `createElement`).
 *
 * Law: for every catalog entry (every bundled entry, and generated entries whose env and header
 * values mix real values with `YOUR_…` placeholders anywhere in the text, e.g. `Bearer
 * YOUR_TOKEN`), the drawer opened to add that entry shows exactly one env row and one header row
 * per configured key, in the configured order, each with its own key and with its own value, or
 * an empty value when that value holds a placeholder.
 *
 * Browser projects do not load the fast-check setup file, so runs and seed are fast-check's
 * defaults (100 runs, random seed); the printed seed replays a failure.
 *
 * Guards:
 * - b7f3685bcb fix(mcp): clear bearer credential placeholders (#2552): only values starting with
 *   `YOUR_` were cleared, so `Bearer YOUR_TOKEN` was prefilled.
 */
import '@emdash/ui/style.css';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { McpCatalogEntry } from '@emdash/core/primitives/mcp/api';
import fc from 'fast-check';
import { act, createElement, type ComponentProps, type FunctionComponent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { McpDrawer } from '@core/features/mcp/browser/components/McpDrawer';
import { catalogData } from '@core/primitives/mcp/api/catalog';
import { ThemeProvider } from '@core/primitives/theme/browser/theme-provider';

vi.mock('@core/features/agents/contributions/browser/agent-selector', async () => {
  const { createElement: h } = await import('react');
  return { AgentSelector: () => h('button', { type: 'button' }, 'Select agent') };
});

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

type Rows = { env: Array<[string, string]>; headers: Array<[string, string]> };

/** The key/value rows of the section whose label is `label`, in display order. */
function rowsOf(sheet: HTMLElement, label: string): Array<[string, string]> {
  const heading = [...sheet.querySelectorAll('label, div, span, p')].find(
    (element) => element.childElementCount === 0 && element.textContent === label
  );
  if (!heading?.parentElement) return [];
  const rows = heading.parentElement.querySelectorAll<HTMLElement>(':scope > div > div');
  return [...rows].flatMap((row) => {
    const inputs = row.querySelectorAll<HTMLInputElement>('input');
    return inputs.length === 2 ? [[inputs[0]!.value, inputs[1]!.value] as [string, string]] : [];
  });
}

// One root for the file; each case renders the drawer once, keyed so it starts fresh.
let host: HTMLDivElement;
let root: Root;
let renders = 0;
beforeAll(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterAll(async () => {
  await act(async () => root.unmount());
  host.remove();
});

/** Renders the drawer for `entry` (one render) and reads its rows. */
async function shownRows(entry: McpCatalogEntry): Promise<Rows> {
  await act(async () => {
    root.render(
      createElement(
        ThemeProvider as FunctionComponent<Omit<ComponentProps<typeof ThemeProvider>, 'children'>>,
        { theme: 'emlight', onThemeChange: vi.fn() },
        createElement(McpDrawer, {
          key: renders++,
          open: true,
          mode: { type: 'add-catalog', entry },
          host: LOCAL_HOST_REF,
          providers: [],
          onOpenChange: vi.fn(),
          onSave: vi.fn(async () => {}),
        })
      )
    );
  });
  const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]');
  if (!sheet) throw new Error('drawer did not open');
  return { env: rowsOf(sheet, 'Environment Variables'), headers: rowsOf(sheet, 'Headers') };
}

function entryOf(key: string, config: Record<string, unknown>): McpCatalogEntry {
  return {
    key,
    name: key,
    description: '',
    docsUrl: '',
    defaultConfig: config,
    credentialKeys: [],
  };
}

/** What each row must show: its own key, and its value or '' for a placeholder. */
function expectedRows(values: Record<string, string> | undefined): Array<[string, string]> {
  return Object.entries(values ?? {}).map(([key, value]) => [
    key,
    value.includes('YOUR_') ? '' : value,
  ]);
}

const word = fc.stringMatching(/^[A-Za-z0-9-]{1,8}$/).filter((w) => !w.includes('YOUR_'));
const value = fc.oneof(
  word,
  fc
    .tuple(
      fc.constantFrom('', 'Bearer ', 'token=', 'x-'),
      fc.constantFrom('YOUR_TOKEN', 'YOUR_API_KEY'),
      fc.constantFrom('', '-suffix')
    )
    .map(([a, b, c]) => `${a}${b}${c}`)
);
const generated = fc.record({
  http: fc.boolean(),
  env: fc.dictionary(fc.stringMatching(/^[A-Z][A-Z_]{0,6}$/), value, { minKeys: 1, maxKeys: 2 }),
  headers: fc.dictionary(fc.stringMatching(/^[A-Z][A-Za-z-]{0,8}$/), value, {
    minKeys: 1,
    maxKeys: 2,
  }),
});

describe('McpDrawer add from catalog', () => {
  it('shows each bundled entry row with its own key and cleared or original value', async () => {
    // Entries without env or headers have no rows to check.
    const withRows = Object.entries(catalogData).filter(
      ([, def]) => def.config.env || def.config.headers
    );
    expect(withRows.length).toBeGreaterThan(0);
    for (const [key, def] of withRows) {
      const config = def.config as Record<string, unknown>;
      const rows = await shownRows(entryOf(key, config));
      expect(rows.env, key).toEqual(expectedRows(config.env as Record<string, string>));
      if (config.headers) {
        expect(rows.headers, key).toEqual(expectedRows(config.headers as Record<string, string>));
      }
    }
  });

  it('shows each generated entry row with its own key and cleared or original value', async () => {
    await fc.assert(
      fc.asyncProperty(generated, async (g) => {
        const config = g.http
          ? { type: 'http', url: 'https://mcp.example.com', headers: g.headers, env: g.env }
          : { command: 'npx', args: ['server'], env: g.env };
        const rows = await shownRows(entryOf('generated', config));
        expect(rows.env).toEqual(expectedRows(g.env));
        if (g.http) expect(rows.headers).toEqual(expectedRows(g.headers));
      })
    );
  });
});
