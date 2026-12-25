import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { McpCatalogEntry, McpServer } from '@emdash/core/primitives/mcp/api';
import { err, ok } from '@emdash/shared';
import { toast } from '@emdash/ui/react/primitives';
import { defineContract } from '@emdash/wire/rpc';
import { cell, expose, type Readable } from '@emdash/wire/state';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getMcpClient } from '@core/features/mcp/api/browser/client';
import { seedSliceWire } from '@core/primitives/wire/browser/testing';
import { mcpContract, mcpDomain } from '../api';
import { McpCard } from './components/McpCard';
import { McpServersList } from './components/McpServersList';
import { useMcps } from './components/useMcps';
import {
  resetInstalledMcpServersLiveModelForTests,
  useInstalledMcpServersLiveModel,
} from './live-model-hooks';
import { McpServerIcon } from './mcpIcons';

vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));

// Done-proof for the core wire seam: the mcp slice's client and live-model
// hook run unmodified against a fake controller impl seeded through
// `seedSliceWire` — no renderer host, no Electron, no other slices. This is
// the pattern for testing any slice in isolation through the seam.

function fakeServer(name: string): McpServer {
  return { name, transport: 'stdio', command: 'npx', args: ['-y', name], env: {}, providers: [] };
}

// Live-model providers bind by endpoint id, and ids are derived from the
// mount path — so the fake provider must be built against the domain-nested
// def, exactly as production mounts slice contracts in the desktop wire.
const nestedMcpContract = defineContract({ [mcpDomain]: mcpContract })[mcpDomain];

const asana: McpCatalogEntry = {
  key: 'asana',
  name: 'Asana',
  description: 'Asana tasks',
  docsUrl: 'https://example.com/asana',
  defaultConfig: { command: 'npx' },
  credentialKeys: [],
};

describe('mcp slice through the wire seam', () => {
  const servers = cell<McpServer[]>([fakeServer('context7')]);
  const savedInputs: unknown[] = [];
  let openServers: () => Promise<Readable<McpServer[]>>;
  let handle: { dispose: () => Promise<void> };
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    savedInputs.length = 0;
    servers.set([fakeServer('context7')]);
    openServers = async () => servers;
    handle = seedSliceWire(mcpDomain, mcpContract, {
      servers: expose(nestedMcpContract.servers, { list: () => openServers() }),
      saveServer: async (input: unknown) => {
        savedInputs.push(input);
        return ok(undefined);
      },
      removeServer: async () => err({ type: 'io', message: 'Read-only configuration' }),
      removeForAgent: async () => ok(undefined),
      listForAgent: async () => ok({ servers: [fakeServer('for-agent')] }),
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    act(() => root.unmount());
    container.remove();
    await resetInstalledMcpServersLiveModelForTests();
    await handle.dispose();
  });

  it('routes slice client procedures to the fake impl', async () => {
    const client = await getMcpClient();

    const saved = await client.saveServer({ host: LOCAL_HOST_REF, server: fakeServer('linear') });
    expect(saved.success).toBe(true);
    expect(savedInputs).toEqual([{ host: LOCAL_HOST_REF, server: fakeServer('linear') }]);

    const listed = await client.listForAgent({ host: LOCAL_HOST_REF, providerId: 'claude' });
    expect(listed).toEqual(ok({ servers: [fakeServer('for-agent')] }));
  });

  it('reports a failed removal once without an unhandled rejection', async () => {
    const queries = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
    const notify = vi.spyOn(toast, 'error').mockReturnValue('error');
    function RemoveButton() {
      const { removeServer } = useMcps(LOCAL_HOST_REF);
      return <button onClick={() => removeServer('context7')}>Remove</button>;
    }

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queries}>
            <RemoveButton />
          </QueryClientProvider>
        );
      });
      await page.getByRole('button', { name: 'Remove' }).click();
      await vi.waitFor(() =>
        expect(notify).toHaveBeenCalledExactlyOnceWith('Failed to remove server', {
          description: 'Read-only configuration',
        })
      );
    } finally {
      notify.mockRestore();
      queries.clear();
    }
  });

  it('shows an error when installed servers fail to load', async () => {
    openServers = async () => {
      throw new Error('Host disconnected');
    };
    const queries = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
    queries.setQueryData(['mcp', 'catalog'], [{ ...asana, key: 'context7', name: 'Context7' }]);
    queries.setQueryData(['agents', 'status', 'local'], []);
    function Servers() {
      const mcp = useMcps(LOCAL_HOST_REF);
      return (
        <McpServersList
          mcp={{ ...mcp, isLoading: mcp.installedError === undefined && !mcp.installed.length }}
          host={LOCAL_HOST_REF}
          drawerMode={null}
          onDrawerModeChange={() => {}}
        />
      );
    }

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queries}>
            <Servers />
          </QueryClientProvider>
        );
      });
      await expect.element(page.getByText('Could not load MCP servers.')).toBeVisible();
      expect(container.textContent).not.toContain('Recommended');

      openServers = async () => servers;
      await page.getByRole('button', { name: 'Retry' }).click();
      await expect.element(page.getByText('Added')).toBeVisible();
      expect(container.textContent).not.toContain('Recommended');
    } finally {
      queries.clear();
    }
  });

  it('Enter on the docs button does not open the drawer', async () => {
    const onAdd = vi.fn();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
      await act(async () =>
        root.render(<McpCard catalogEntry={asana} providers={[]} onAdd={onAdd} />)
      );
      container.querySelector<HTMLElement>('[aria-label="View Asana docs"]')!.focus();
      await userEvent.keyboard('{Enter}');

      expect(open).toHaveBeenCalledWith(asana.docsUrl, '_blank', 'noopener,noreferrer');
      expect(onAdd).not.toHaveBeenCalled();
      // One tab stop per action, so there is no wrapper whose click reaches the card.
      expect(container.querySelectorAll('button')).toHaveLength(2);

      container.querySelector<HTMLElement>('[role="button"]')!.focus();
      await userEvent.keyboard('{Enter}');
      expect(onAdd).toHaveBeenCalledExactlyOnceWith(asana);
    } finally {
      open.mockRestore();
    }
  });

  it('renders the catalog icon for a known server', async () => {
    await act(async () =>
      root.render(
        <>
          <McpServerIcon name="Asana" iconKey="asana" />
          <McpServerIcon name="Unknown" iconKey="mcp_default" />
        </>
      )
    );

    const [known, fallback] = [...container.querySelectorAll('svg')].map((svg) => svg.outerHTML);
    expect(fallback).toBeTruthy();
    expect(known).toBeTruthy();
    expect(known).not.toBe(fallback);
  });

  it('streams live-model updates into the slice hook', async () => {
    function InstalledServers() {
      const { data, isLoading } = useInstalledMcpServersLiveModel(LOCAL_HOST_REF);
      return (
        <div data-names={data.map((server) => server.name).join(',')} data-loading={isLoading} />
      );
    }

    await act(async () => {
      root.render(<InstalledServers />);
    });
    await vi.waitFor(() =>
      expect(container.firstElementChild?.getAttribute('data-names')).toBe('context7')
    );

    act(() => {
      servers.set([fakeServer('context7'), fakeServer('playwright')]);
    });
    await vi.waitFor(() =>
      expect(container.firstElementChild?.getAttribute('data-names')).toBe('context7,playwright')
    );
  });
});
