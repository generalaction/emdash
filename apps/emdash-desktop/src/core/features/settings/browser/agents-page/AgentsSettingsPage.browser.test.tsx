import '@emdash/ui/style.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type * as AgentsClientModule from '@core/features/agents/api/browser/client';
import { SettingsPage } from '@core/features/settings/browser/components/SettingsPage';
import type { SettingsPageTab } from '@core/features/settings/contributions/views';
import type { AgentPayload } from '@core/primitives/agents/api';
import { ThemeProvider } from '@core/primitives/theme/browser';

const client = vi.hoisted(() => ({
  list: vi.fn(),
  listMetadata: vi.fn(),
  listAgentInstallationStatus: vi.fn(),
}));
vi.mock('@core/features/agents/api/browser/client', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentsClientModule>()),
  getAgentsClient: async () => client,
}));
vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({
  openExternal: vi.fn(),
  getHostClient: vi.fn(),
}));
vi.mock('@core/features/settings/browser/agents-page/AgentDetailSheet', () => ({
  AgentDetailSheet: () => null,
}));
// Only the Agents page is real; the others are headings that show which tab is active.
vi.mock('@core/manifests/browser/settings-page-contributions', async () => {
  const { AgentsSettingsPage } =
    await import('@core/features/settings/browser/agents-page/AgentsSettingsPage');
  const labels = {
    general: 'General',
    integrations: 'Integrations',
    interface: 'Interface',
    browser: 'Browser',
    repository: 'Repository',
    prompts: 'Prompts',
    usage: 'Usage',
    system: 'System',
    'workspaces-local': 'Workspaces',
    conversations: 'Conversations',
    'clis-models': 'Agents',
    mcp: 'MCP',
    skills: 'Skills',
    connections: 'Machines',
  };
  return {
    settingsPageContributions: Object.entries(labels).map(([id, label]) => ({
      id,
      label,
      component: id === 'clis-models' ? AgentsSettingsPage : () => <h2>{label}</h2>,
    })),
  };
});

const ALL_PAGES = [
  'General',
  'Integrations',
  'Interface',
  'Browser',
  'Repository',
  'Prompts',
  'Usage',
  'System',
  'Workspaces',
  'Conversations',
  'Agents',
  'MCP',
  'Skills',
  'Machines',
];
const CLAUDE_PAGES = ['General', 'Usage', 'Agents'];
const ALL_AGENTS = ['Amp', 'Claude Code', 'OpenCode'];

function agent(id: string, name: string): AgentPayload {
  return {
    id,
    name,
    description: '',
    websiteUrl: '',
    icon: { kind: 'svg', variants: [{ minSize: 0, light: '<svg />' }] },
    capabilities: {
      acp: { kind: 'none' },
      auth: { kind: 'none' },
      hostDependency: { updates: { kind: 'none' } },
      models: { kind: 'none' },
      effort: { kind: 'none' },
      prompt: { kind: 'none' },
      sessions: { kind: 'none' },
      autoApprove: { kind: 'none' },
      hooks: { kind: 'none' },
      mcp: { kind: 'none' },
      plugins: { kind: 'none' },
      trust: { kind: 'none' },
    },
    installDocs: null,
    status: 'missing',
    version: null,
    latestVersion: null,
    updateAvailable: false,
    command: null,
    installations: [],
    used: { kind: 'auto' },
    installOptions: [],
    settings: { value: {}, defaults: {}, overrides: {} },
  };
}

const settingsSearch = page.getByRole('searchbox', { name: 'Search settings' });
const agentsSearch = page.getByRole('searchbox', { name: 'Search agents…' });

function sidebarPages(): string[] {
  return Array.from(document.querySelectorAll('nav button'), (button) =>
    (button.textContent ?? '').replace(/\d+$/, '')
  );
}

function shownAgents(): string[] {
  return ALL_AGENTS.filter((name) => page.getByText(name, { exact: true }).query() !== null);
}

async function expectActivePage(name: string) {
  await expect.element(page.getByRole('heading', { level: 2, name, exact: true })).toBeVisible();
}

/** Global Settings search is `query`, and the sidebar lists exactly `pages`. */
async function expectSettingsSearch(query: string, pages: string[]) {
  await expect.element(settingsSearch).toHaveValue(query);
  await expect.poll(sidebarPages).toEqual(pages);
}

/** Types one key at a time: the original bug fired mid-word. */
async function typeInto(search: typeof settingsSearch, text: string) {
  await search.click();
  await userEvent.keyboard(text);
}

describe('Agents search inside Settings', () => {
  let host: HTMLDivElement;
  let root: Root;
  let queries: QueryClient;
  let visitedTabs: SettingsPageTab[];

  function Fixture({ initialTab }: { initialTab: SettingsPageTab }) {
    const [tab, setTab] = useState(initialTab);
    return (
      <QueryClientProvider client={queries}>
        <ThemeProvider theme="emlight" onThemeChange={vi.fn()}>
          <SettingsPage
            tab={tab}
            onTabChange={(next) => {
              visitedTabs.push(next);
              setTab(next);
            }}
            openDetail={vi.fn()}
            closeDetail={vi.fn()}
            setDetailPath={vi.fn()}
          />
        </ThemeProvider>
      </QueryClientProvider>
    );
  }

  async function renderSettings(initialTab: SettingsPageTab) {
    flushSync(() => root.render(<Fixture initialTab={initialTab} />));
    await expect.poll(sidebarPages).toEqual(ALL_PAGES);
  }

  async function renderAgentsPage() {
    await renderSettings('clis-models');
    await expect.poll(shownAgents).toEqual(ALL_AGENTS);
  }

  beforeEach(async () => {
    await page.viewport(1100, 800);
    const agents = [
      agent('claude', 'Claude Code'),
      agent('opencode', 'OpenCode'),
      agent('amp', 'Amp'),
    ];
    client.list.mockResolvedValue({ success: true, data: agents });
    client.listMetadata.mockResolvedValue(agents);
    client.listAgentInstallationStatus.mockResolvedValue({ success: true, data: [] });
    visitedTabs = [];
    queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.createElement('div');
    host.style.cssText = 'display:flex;width:1060px;height:780px';
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
    queries.clear();
  });

  it('stays on Agents when the agent name also matches another settings page', async () => {
    await renderAgentsPage();

    await typeInto(agentsSearch, 'open');

    await expect.poll(shownAgents).toEqual(['OpenCode']);
    await expect.element(agentsSearch).toHaveValue('open');
    await expect.element(agentsSearch).toHaveFocus();
    await expectActivePage('Agents');
    await expectSettingsSearch('', ALL_PAGES);
    expect(visitedTabs).toEqual([]);
  });

  it.each([
    { query: 'amp', agents: ['Amp'] },
    { query: 'claude', agents: ['Claude Code'] },
    { query: 'zzz-no-agent', agents: [] },
  ])('leaves the settings sidebar alone while filtering agents by $query', async (example) => {
    await renderAgentsPage();

    await typeInto(agentsSearch, example.query);

    await expect.poll(shownAgents).toEqual(example.agents);
    if (example.agents.length === 0) {
      await expect.element(page.getByText('No agents match your search')).toBeVisible();
    }
    await expectActivePage('Agents');
    await expectSettingsSearch('', ALL_PAGES);
    expect(visitedTabs).toEqual([]);

    await agentsSearch.fill('');
    await expect.poll(shownAgents).toEqual(ALL_AGENTS);
    await expectSettingsSearch('', ALL_PAGES);
  });

  it('pre-fills the agents filter from settings search and keeps later edits local', async () => {
    await renderSettings('interface');

    await typeInto(settingsSearch, 'claude');
    await expectSettingsSearch('claude', CLAUDE_PAGES);
    await expectActivePage('General');

    await page
      .getByRole('navigation')
      .getByRole('button', { name: /^Agents/ })
      .click();
    await expect.element(agentsSearch).toHaveValue('claude');
    await expect.poll(shownAgents).toEqual(['Claude Code']);
    visitedTabs = [];

    await agentsSearch.fill('');
    await expect.poll(shownAgents).toEqual(ALL_AGENTS);
    await expectSettingsSearch('claude', CLAUDE_PAGES);

    await typeInto(agentsSearch, 'opencode');
    await expect.poll(shownAgents).toEqual(['OpenCode']);
    await expectSettingsSearch('claude', CLAUDE_PAGES);
    await expectActivePage('Agents');

    await settingsSearch.fill('');
    await expect.element(agentsSearch).toHaveValue('');
    await expect.poll(shownAgents).toEqual(ALL_AGENTS);
    await expectSettingsSearch('', ALL_PAGES);
    await expectActivePage('Agents');
    expect(visitedTabs).toEqual([]);
  });

  it('follows settings search while Agents is open and when it switches to Agents', async () => {
    await renderSettings('interface');

    await typeInto(settingsSearch, 'gemini');
    await expectSettingsSearch('gemini', ['Agents']);
    await expectActivePage('Agents');
    await expect.element(agentsSearch).toHaveValue('gemini');

    await settingsSearch.fill('claude');
    await expect.element(agentsSearch).toHaveValue('claude');
    await expect.poll(shownAgents).toEqual(['Claude Code']);
    await expectActivePage('Agents');
  });

  it('still routes a settings search for "open" from Agents to Interface', async () => {
    await renderAgentsPage();

    await typeInto(settingsSearch, 'open');

    await expectActivePage('Interface');
    await expectSettingsSearch('open', ['Interface', 'Browser']);
    await expect.element(settingsSearch).toHaveFocus();
  });

  it('types "/" into the agents filter instead of focusing settings search', async () => {
    await renderAgentsPage();

    await typeInto(agentsSearch, '/');

    await expect.element(agentsSearch).toHaveValue('/');
    await expect.element(agentsSearch).toHaveFocus();
    await expectSettingsSearch('', ALL_PAGES);

    (
      page.getByRole('button', { name: 'Refresh agent detection' }).element() as HTMLElement
    ).focus();
    await userEvent.keyboard('/');
    await expect.element(settingsSearch).toHaveFocus();
    await expect.element(settingsSearch).toHaveValue('');
  });
});
