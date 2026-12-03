/**
 * Property test for adding an MCP server from the catalog (browser project).
 *
 * Law: for every catalog entry (every bundled entry, and generated entries whose env and header
 * values mix real values with `YOUR_…` placeholders anywhere in the text, e.g. `Bearer
 * YOUR_TOKEN`), the drawer opened to add that entry shows no field prefilled with a placeholder,
 * and shows every other env and header value unchanged.
 *
 * Guards:
 * - b7f3685bcb fix(mcp): clear bearer credential placeholders (#2552): only values starting with
 *   `YOUR_` were cleared, so `Bearer YOUR_TOKEN` was prefilled.
 */
import '@emdash/ui/style.css';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { McpCatalogEntry } from '@emdash/core/primitives/mcp/api';
import fc from 'fast-check';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpDrawer } from '@core/features/mcp/browser/components/McpDrawer';
import { catalogData } from '@core/primitives/mcp/api/catalog';
import { ThemeProvider } from '@core/primitives/theme/browser/theme-provider';

vi.mock('@core/features/agents/contributions/browser/agent-selector', () => ({
  AgentSelector: () => <button type="button">Select agent</button>,
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function shownValues(entry: McpCatalogEntry): Promise<string[]> {
  await act(async () => {
    root.render(
      <ThemeProvider theme="emlight" onThemeChange={vi.fn()}>
        <McpDrawer
          open
          mode={{ type: 'add-catalog', entry }}
          host={LOCAL_HOST_REF}
          providers={[]}
          onOpenChange={vi.fn()}
          onSave={vi.fn(async () => {})}
        />
      </ThemeProvider>
    );
  });
  const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]');
  return [
    ...(sheet?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea') ?? []),
  ].map((field) => field.value);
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

function expectations(config: Record<string, unknown>) {
  const values = [
    ...Object.values((config.env as Record<string, string>) ?? {}),
    ...Object.values((config.headers as Record<string, string>) ?? {}),
  ];
  return {
    kept: values.filter((v) => !v.includes('YOUR_') && v.length > 0),
  };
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
  env: fc.dictionary(fc.stringMatching(/^[A-Z][A-Z_]{0,6}$/), value, { maxKeys: 3 }),
  headers: fc.dictionary(fc.stringMatching(/^[A-Z][A-Za-z-]{0,8}$/), value, { maxKeys: 3 }),
});

describe('McpDrawer add from catalog', () => {
  it('never prefills a placeholder and keeps every real value, for every bundled entry', async () => {
    for (const [key, def] of Object.entries(catalogData)) {
      const shown = await shownValues(entryOf(key, def.config));
      expect(
        shown.filter((v) => v.includes('YOUR_')),
        key
      ).toEqual([]);
      for (const kept of expectations(def.config).kept) expect(shown, key).toContain(kept);
    }
  });

  it('never prefills a placeholder and keeps every real value, for generated entries', async () => {
    await fc.assert(
      fc.asyncProperty(generated, async (g) => {
        const config = g.http
          ? { type: 'http', url: 'https://mcp.example.com', headers: g.headers }
          : { command: 'npx', args: ['server'], env: g.env };
        const shown = await shownValues(entryOf('generated', config));
        expect(shown.filter((v) => v.includes('YOUR_'))).toEqual([]);
        for (const kept of expectations(config).kept) expect(shown).toContain(kept);
      })
    );
  });
});
