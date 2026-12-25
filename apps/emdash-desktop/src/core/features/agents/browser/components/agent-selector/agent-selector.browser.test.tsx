import '@emdash/ui/style.css';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { AgentSelector } from '@core/features/agents/contributions/browser/agent-selector';

vi.mock(
  '@core/features/agents/api/browser/components/agent-selector/use-agent-availability',
  () => ({
    useAgentAvailability: () => ({
      groups: [
        {
          value: 'installed',
          label: 'Installed',
          items: [
            {
              value: 'codex',
              label: 'Codex',
              agentId: 'codex',
              disabled: false,
              canInstall: false,
              supportsAcp: true,
            },
          ],
        },
        {
          value: 'not-installed',
          label: 'Not installed',
          items: [
            {
              value: 'grok',
              label: 'Grok',
              agentId: 'grok',
              disabled: true,
              canInstall: true,
              supportsAcp: false,
            },
          ],
        },
      ],
    }),
  })
);

vi.mock('@core/features/agents/browser/components/agent-selector/agent-info-card', async () => {
  const { createElement } = await import('react');
  return {
    AgentInfoCard: ({ id }: { id: string }) =>
      createElement(
        'div',
        { 'data-testid': 'agent-details' },
        `Details for ${id}`,
        createElement('input', { 'aria-label': 'Executable path' })
      ),
  };
});

vi.mock('@core/features/agents/contributions/browser/agent-icon', async () => {
  const { createElement } = await import('react');
  return {
    AgentIcon: ({ id }: { id: string }) =>
      createElement('span', { 'aria-hidden': true, 'data-agent-icon': id }),
  };
});

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('AgentSelector', () => {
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

  it('shows Chat UI and TUI capability icons instead of a Chat UI pill', async () => {
    await act(async () => {
      root.render(<AgentSelector value="codex" onChange={vi.fn()} />);
    });

    const trigger = host.querySelector<HTMLElement>('[data-slot="combobox-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());

    const codexOption = page.getByRole('option', { name: 'Codex' }).element();
    expect(codexOption.querySelector('[aria-label="Supports Chat UI"]')).not.toBeNull();
    expect(codexOption.querySelector('[aria-label="Supports TUI"]')).not.toBeNull();
    expect(codexOption.textContent).not.toContain('Chat UI');

    const grokOption = page.getByRole('option', { name: 'Grok' }).element();
    expect(grokOption.querySelector('[aria-label="Supports Chat UI"]')).toBeNull();
    expect(grokOption.querySelector('[aria-label="Supports TUI"]')).not.toBeNull();
  });

  it('shows agent details when an uninstalled agent is hovered', async () => {
    await act(async () => {
      root.render(<AgentSelector value="codex" onChange={vi.fn()} />);
    });

    const trigger = host.querySelector<HTMLElement>('[data-slot="combobox-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => trigger!.click());

    const uninstalledAgent = page.getByRole('option', { name: 'Grok' });
    const uninstalledAgentElement = uninstalledAgent.element();
    expect(uninstalledAgentElement.hasAttribute('data-disabled')).toBe(true);
    expect(getComputedStyle(uninstalledAgentElement).pointerEvents).toBe('auto');

    await uninstalledAgent.hover();

    await vi.waitFor(
      () => {
        expect(document.body.textContent).toContain('Details for grok');
      },
      { timeout: 2_000 }
    );
  });

  describe('dismissing the agent details', () => {
    const details = page.getByTestId('agent-details');
    const search = page.getByPlaceholder('Search agents...');
    /** Longer than the hover card's close delay. */
    const pastCloseDelay = () => new Promise((resolve) => setTimeout(resolve, 500));

    beforeEach(async () => {
      await act(async () => {
        root.render(<AgentSelector value="codex" onChange={vi.fn()} />);
      });
      const trigger = host.querySelector<HTMLElement>('[data-slot="combobox-trigger"]');
      await act(async () => trigger!.click());
      await page.getByRole('option', { name: 'Grok' }).hover();
      await expect.element(details, { timeout: 2_000 }).toBeVisible();
    });

    it('closes when the pointer leaves the row', async () => {
      await search.hover();
      await expect.poll(() => details.query()).toBeNull();
    });

    it('closes on Escape', async () => {
      await userEvent.keyboard('{Escape}');
      await expect.poll(() => details.query()).toBeNull();
    });

    it('stays open while the pointer is on the details', async () => {
      await details.hover();
      await pastCloseDelay();
      await expect.element(details).toBeVisible();

      await search.hover();
      await expect.poll(() => details.query()).toBeNull();
    });

    it('stays open, with the list, while its input is in use', async () => {
      await page.getByRole('textbox', { name: 'Executable path' }).click();
      await search.hover();
      await pastCloseDelay();

      await expect.element(details).toBeVisible();
      await expect.element(page.getByRole('option', { name: 'Codex' })).toBeVisible();
    });
  });
});
