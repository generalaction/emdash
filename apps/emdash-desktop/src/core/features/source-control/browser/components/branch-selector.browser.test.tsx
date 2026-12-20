import '@emdash/ui/style.css';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { GitBranchRef, GitRemote } from '@core/primitives/git/api';
import { BranchSelector } from './branch-selector';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

const ORIGIN_REMOTE: GitRemote = {
  name: 'origin',
  url: 'https://example.invalid/org/repo.git',
};

const UPSTREAM_REMOTE: GitRemote = {
  name: 'upstream',
  url: 'https://example.invalid/upstream/repo.git',
};

function buildLargeBranchFixture(remoteCount = 240): {
  branches: GitBranchRef[];
  initialValue: GitBranchRef;
} {
  const localBranches: GitBranchRef[] = [
    { type: 'local', branch: 'main', remote: ORIGIN_REMOTE },
    { type: 'local', branch: 'café' },
  ];

  const specialOriginNames = [
    '_reserve/café-slot',
    '_reserve/locked-00',
    'aaa-sorted-insert',
    'café',
    'café-v2',
    'feature/main',
    'foo-bar',
    'foo.bar',
    'foo_bar',
    'main',
    'main-v2',
    'release-v1-0',
    'release/v1.0',
    'résumé-fix',
    'zzz-distant-target',
  ];

  const bulkCount = Math.max(0, remoteCount - specialOriginNames.length);
  const originNames = [...specialOriginNames];
  for (let i = 0; i < bulkCount; i += 1) {
    const team = String(Math.floor((i * 10) / Math.max(1, bulkCount))).padStart(2, '0');
    const seq = String(i).padStart(5, '0');
    originNames.push(`team-${team}/branch-${seq}`);
  }
  originNames.sort();

  const originBranches: GitBranchRef[] = originNames.map((branch) => ({
    type: 'remote',
    branch,
    remote: ORIGIN_REMOTE,
  }));

  const upstreamBranches: GitBranchRef[] = [
    { type: 'remote', branch: 'main', remote: UPSTREAM_REMOTE },
    { type: 'remote', branch: 'upstream-only', remote: UPSTREAM_REMOTE },
  ];

  return {
    branches: [...localBranches, ...originBranches, ...upstreamBranches],
    initialValue: { type: 'remote', branch: 'main', remote: ORIGIN_REMOTE },
  };
}

function getSearchInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[placeholder="Search branches"]');
  expect(input).not.toBeNull();
  return input!;
}

function getListboxViewport(): HTMLElement {
  const list = document.querySelector<HTMLElement>('[role="listbox"]');
  expect(list).not.toBeNull();
  let current: HTMLElement | null = list!.parentElement;
  while (current && current !== document.body) {
    const overflowY = getComputedStyle(current).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return current;
    }
    current = current.parentElement;
  }
  return list!.parentElement!;
}

function isElementVisibleInViewport(el: Element, viewport: HTMLElement): boolean {
  const elRect = el.getBoundingClientRect();
  const vpRect = viewport.getBoundingClientRect();
  return elRect.height > 0 && elRect.bottom > vpRect.top && elRect.top < vpRect.bottom;
}

function isElementFullyVisibleInViewport(el: Element, viewport: HTMLElement): boolean {
  const elRect = el.getBoundingClientRect();
  const vpRect = viewport.getBoundingClientRect();
  return (
    elRect.height > 0 && elRect.top >= vpRect.top - 0.5 && elRect.bottom <= vpRect.bottom + 0.5
  );
}

function Harness({
  initialBranches,
  initialValue,
  onSelect,
  onRefresh,
  setBranchesRef,
  containerStyle,
}: {
  initialBranches: GitBranchRef[];
  initialValue: GitBranchRef;
  onSelect?: (branch: GitBranchRef) => void;
  onRefresh?: (setBranches: React.Dispatch<React.SetStateAction<GitBranchRef[]>>) => void;
  setBranchesRef?: React.MutableRefObject<React.Dispatch<
    React.SetStateAction<GitBranchRef[]>
  > | null>;
  containerStyle?: React.CSSProperties;
}) {
  const [branches, setBranches] = useState<GitBranchRef[]>(initialBranches);
  const [value, setValue] = useState<GitBranchRef>(initialValue);
  if (setBranchesRef) setBranchesRef.current = setBranches;

  return (
    <div style={containerStyle ?? { padding: 24, width: 420 }}>
      <BranchSelector
        branches={branches}
        value={value}
        onValueChange={(next) => {
          setValue(next);
          onSelect?.(next);
        }}
        onRefresh={onRefresh ? () => onRefresh(setBranches) : undefined}
        remotes={[ORIGIN_REMOTE, UPSTREAM_REMOTE]}
        selectedRemoteName={ORIGIN_REMOTE.name}
      />
    </div>
  );
}

describe('BranchSelector degraded actions', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
  });

  it('keeps refresh focusable with a reason and does not present unavailable branches as empty', async () => {
    const onRefresh = vi.fn();
    await act(async () => {
      root.render(
        <BranchSelector
          branches={[]}
          onValueChange={vi.fn()}
          onRefresh={onRefresh}
          refreshDisabledReason="Unavailable while this Project’s Machine is offline."
          observationKind="unavailable"
        />
      );
    });

    const trigger = host.querySelector('button');
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const refresh = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh branches"]'
    );
    expect(refresh?.disabled).toBe(false);
    expect(refresh?.getAttribute('aria-disabled')).toBe('true');
    expect(refresh?.getAttribute('aria-description')).toContain('Machine is offline');
    refresh?.click();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Branches unavailable');
  });
});

describe('BranchSelector large-list virtualization and interactions', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = false;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    root.unmount();
    document.body.replaceChildren();
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });

  async function renderAndOpen(
    props: React.ComponentProps<typeof Harness>
  ): Promise<HTMLButtonElement> {
    root.render(<Harness {...props} />);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-slot="combobox-trigger"]')).not.toBeNull();
    });
    return openTrigger();
  }

  async function openTrigger(): Promise<HTMLButtonElement> {
    const trigger = host.querySelector<HTMLButtonElement>('[data-slot="combobox-trigger"]');
    expect(trigger).not.toBeNull();
    await userEvent.click(trigger!);
    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        'input[placeholder="Search branches"]'
      );
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
    });
    return trigger!;
  }

  async function waitForPopupDetached(): Promise<void> {
    await vi.waitFor(() => {
      expect(document.querySelector('[data-slot="combobox-content"]')).toBeNull();
    });
  }

  async function waitFrames(count = 6): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
    }
  }

  it('virtualizes large remote lists on first paint and keeps distant selections visible on reopen', async () => {
    const { branches, initialValue } = buildLargeBranchFixture(240);
    const onSelect = vi.fn();
    const setBranchesRef: React.MutableRefObject<React.Dispatch<
      React.SetStateAction<GitBranchRef[]>
    > | null> = { current: null };

    root.render(
      <Harness
        initialBranches={branches}
        initialValue={initialValue}
        onSelect={onSelect}
        setBranchesRef={setBranchesRef}
      />
    );
    await vi.waitFor(() => {
      expect(host.querySelector('[data-slot="combobox-trigger"]')).not.toBeNull();
    });

    // Track peak mounted option count across every mutation tick from frame 0 to guard first paint.
    let maxObservedOptions = 0;
    const optionCountObserver = new MutationObserver(() => {
      const count = document.querySelectorAll('[role="option"]').length;
      if (count > maxObservedOptions) maxObservedOptions = count;
    });
    optionCountObserver.observe(document.body, { childList: true, subtree: true });

    try {
      await openTrigger();

      // Fail-before assertion: unmodified BranchSelector mounts all 240 option nodes;
      // virtualized BranchSelector bounds rendered DOM rows from first paint while preserving aria-setsize.
      await vi.waitFor(() => {
        const options = document.querySelectorAll('[role="option"]');
        expect(options.length).toBeGreaterThan(0);
        expect(options.length).toBeLessThan(40);
        expect(options[0]?.getAttribute('aria-setsize')).toBe('240');
        const selected = document.querySelector('[role="option"][aria-selected="true"]');
        expect(selected?.textContent?.trim()).toBe('origin/main');
        expect(isElementVisibleInViewport(selected!, getListboxViewport())).toBe(true);
      });
      expect(maxObservedOptions).toBeGreaterThan(0);
      expect(maxObservedOptions).toBeLessThan(40);
    } finally {
      optionCountObserver.disconnect();
    }

    // Select a distant branch at the very end of the list, close, then reopen.
    await userEvent.type(getSearchInput(), 'zzz-distant-target');
    await vi.waitFor(() => {
      const options = document.querySelectorAll('[role="option"]');
      expect(options.length).toBe(1);
      expect(options[0]?.textContent?.trim()).toBe('origin/zzz-distant-target');
    });
    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();

    expect(onSelect).toHaveBeenLastCalledWith({
      type: 'remote',
      branch: 'zzz-distant-target',
      remote: ORIGIN_REMOTE,
    });

    await openTrigger();
    await vi.waitFor(() => {
      const options = document.querySelectorAll('[role="option"]');
      expect(options.length).toBeLessThan(40);
      expect(options[0]?.getAttribute('aria-setsize')).toBe('240');
      const selected = document.querySelector('[role="option"][aria-selected="true"]');
      expect(selected?.textContent?.trim()).toBe('origin/zzz-distant-target');
      expect(isElementVisibleInViewport(selected!, getListboxViewport())).toBe(true);
    });
    // Confirm the reopened wrapped row remains fully visible after layout/animation settles,
    // and that a subsequent manual wheel scroll stays put across a background refresh.
    await waitFrames(10);
    const settledSelected = document.querySelector('[role="option"][aria-selected="true"]');
    expect(settledSelected?.textContent?.trim()).toBe('origin/zzz-distant-target');
    expect(isElementFullyVisibleInViewport(settledSelected!, getListboxViewport())).toBe(true);

    const vp = getListboxViewport();
    vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -2400, bubbles: true }));
    vp.scrollTop = 1200;
    vp.dispatchEvent(new Event('scroll'));
    await waitFrames(4);
    const manualTop = vp.scrollTop;
    expect(manualTop).toBeLessThan(2000);
    setBranchesRef.current!((prev) => [
      { type: 'remote', branch: 'aaa-leading-refresh', remote: ORIGIN_REMOTE },
      ...prev,
    ]);
    await waitFrames(8);
    expect(Math.abs(vp.scrollTop - manualTop)).toBeLessThan(200);
  });

  it('scrolls across the viewport edge on keyboard navigation with valid active-descendant and Enter', async () => {
    const { branches, initialValue } = buildLargeBranchFixture(240);
    const onSelect = vi.fn();

    await renderAndOpen({ initialBranches: branches, initialValue, onSelect });

    // Wait for initial selected item mount, then step down past the bottom viewport edge.
    await vi.waitFor(() => {
      expect(document.querySelector('[role="option"][aria-selected="true"]')).not.toBeNull();
    });

    for (let i = 0; i < 16; i += 1) {
      await userEvent.keyboard('{ArrowDown}');
    }

    let highlightedLabel = '';
    await vi.waitFor(() => {
      const input = getSearchInput();
      const activeId = input.getAttribute('aria-activedescendant');
      expect(activeId).toBeTruthy();
      const activeEl = document.getElementById(activeId!);
      expect(activeEl).not.toBeNull();
      expect(activeEl?.hasAttribute('data-highlighted')).toBe(true);
      const viewport = getListboxViewport();
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(isElementVisibleInViewport(activeEl!, viewport)).toBe(true);
      highlightedLabel = activeEl!.textContent?.trim() ?? '';
      expect(highlightedLabel).toMatch(/^origin\//);
    });

    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();

    expect(onSelect).toHaveBeenCalledTimes(1);
    const selected = onSelect.mock.calls[0]?.[0] as GitBranchRef;
    expect(selected.type).toBe('remote');
    expect(`origin/${selected.branch}`).toBe(highlightedLabel);

    // Reopen at a narrow 160px width where rows wrap to 2-3 lines (44-70px), filter with 'a',
    // wrap with ArrowUp to the last matching option, confirm settled full visibility before Enter,
    // and confirm the selected row stays fully visible on reopen.
    root.unmount();
    host.replaceChildren();
    root = createRoot(host);
    const wrapSelect = vi.fn();
    await renderAndOpen({
      initialBranches: branches,
      initialValue,
      onSelect: wrapSelect,
      containerStyle: { display: 'grid', width: 160 },
    });
    await userEvent.type(getSearchInput(), 'a');
    await vi.waitFor(() => {
      const first = document.querySelector('[role="option"][data-highlighted]');
      expect(first).not.toBeNull();
      expect(first?.textContent?.trim()).not.toBe('origin/zzz-distant-target');
    });
    await userEvent.keyboard('{ArrowUp}');
    await waitFrames(10);
    await vi.waitFor(() => {
      const input = getSearchInput();
      const activeId = input.getAttribute('aria-activedescendant');
      expect(activeId).toBeTruthy();
      const activeEl = document.getElementById(activeId!);
      expect(activeEl).not.toBeNull();
      expect(activeEl?.hasAttribute('data-highlighted')).toBe(true);
      expect(activeEl?.textContent?.trim()).toBe('origin/zzz-distant-target');
      expect(isElementFullyVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });
    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();
    expect(wrapSelect).toHaveBeenLastCalledWith({
      type: 'remote',
      branch: 'zzz-distant-target',
      remote: ORIGIN_REMOTE,
    });

    await openTrigger();
    await waitFrames(10);
    await vi.waitFor(() => {
      const selectedRow = document.querySelector('[role="option"][aria-selected="true"]');
      expect(selectedRow?.textContent?.trim()).toBe('origin/zzz-distant-target');
      expect(isElementFullyVisibleInViewport(selectedRow!, getListboxViewport())).toBe(true);
    });
  });

  it('keeps the wrapped highlight visible when a branch arrives during ArrowUp', async () => {
    const { branches, initialValue } = buildLargeBranchFixture();
    const setBranchesRef = React.createRef<React.Dispatch<React.SetStateAction<GitBranchRef[]>>>();
    const onSelect = vi.fn();
    await renderAndOpen({
      initialBranches: branches,
      initialValue,
      setBranchesRef,
      onSelect,
      containerStyle: { display: 'grid', width: 160 },
    });

    const input = getSearchInput();
    const activeRow = () =>
      document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
    await userEvent.type(input, 'a');
    await vi.waitFor(() => expect(activeRow()?.getAttribute('aria-posinset')).toBe('1'));
    const matches = Number(activeRow()?.getAttribute('aria-setsize'));

    // Schedule the inventory update from keydown so it lands during the jump.
    const added: GitBranchRef = {
      type: 'remote',
      branch: '000-aaa-inserted-00',
      remote: ORIGIN_REMOTE,
    };
    input.addEventListener(
      'keydown',
      () => requestAnimationFrame(() => setBranchesRef.current!([added, ...branches])),
      { once: true }
    );
    await userEvent.keyboard('{ArrowUp}');
    await waitFrames(10);

    const row = activeRow();
    expect(document.activeElement).toBe(input);
    expect(row?.getAttribute('aria-setsize')).toBe(String(matches + 1));
    expect(row?.getAttribute('aria-posinset')).toBe(String(matches));
    expect(row?.hasAttribute('data-highlighted')).toBe(true);
    expect(row?.getAttribute('aria-disabled')).not.toBe('true');
    const label = row!.textContent?.trim() ?? '';
    expect(label).toMatch(/^origin\//);
    expect.soft(isElementFullyVisibleInViewport(row!, getListboxViewport()), label).toBe(true);

    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({
      type: 'remote',
      branch: label.slice('origin/'.length),
      remote: ORIGIN_REMOTE,
    });
  });

  it('preserves native accented and punctuation search, exact ranking, disabled rows, local/remote names, and remote footer switching', async () => {
    const { branches, initialValue } = buildLargeBranchFixture(240);
    const onSelect = vi.fn();

    const trigger = await renderAndOpen({ initialBranches: branches, initialValue, onSelect });
    const input = getSearchInput();

    // Accent-insensitive matching (Base UI Intl.Collator sensitivity: 'base')
    await userEvent.type(input, 'cafe');
    await vi.waitFor(() => {
      const labels = Array.from(document.querySelectorAll('[role="option"]')).map((el) =>
        el.textContent?.trim()
      );
      expect(labels).toEqual(['origin/_reserve/café-slot', 'origin/café', 'origin/café-v2']);
      const disabledSlot = document.querySelector('[role="option"]');
      expect(disabledSlot?.getAttribute('aria-disabled')).toBe('true');
    });

    // Punctuation-insensitive matching with exact match prioritized first
    await userEvent.clear(input);
    await userEvent.type(input, 'foo-bar');
    await vi.waitFor(() => {
      const opts = Array.from(document.querySelectorAll('[role="option"]'));
      expect(opts.map((el) => el.textContent?.trim())).toEqual([
        'origin/foo-bar',
        'origin/foo.bar',
        'origin/foo_bar',
      ]);
      expect(opts[0]?.hasAttribute('data-highlighted')).toBe(true);
    });

    // Exact match ranked over prefix matches
    await userEvent.clear(input);
    await userEvent.type(input, 'main');
    await vi.waitFor(() => {
      const opts = Array.from(document.querySelectorAll('[role="option"]'));
      expect(opts[0]?.textContent?.trim()).toBe('origin/main');
      expect(opts[0]?.hasAttribute('data-highlighted')).toBe(true);
      expect(opts.map((el) => el.textContent?.trim())).toContain('origin/feature/main');
      expect(opts.map((el) => el.textContent?.trim())).toContain('origin/main-v2');
    });

    // Disabled _reserve entry cannot be selected via Enter
    await userEvent.clear(input);
    await userEvent.type(input, '_reserve/locked-00');
    await vi.waitFor(() => {
      const opt = document.querySelector('[role="option"]');
      expect(opt?.textContent?.trim()).toBe('origin/_reserve/locked-00');
      expect(opt?.getAttribute('aria-disabled')).toBe('true');
    });
    await userEvent.keyboard('{Enter}');
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.querySelector('[data-slot="combobox-content"]')).not.toBeNull();

    // Remote footer switcher: origin -> upstream keeps popup open and switches list
    await userEvent.clear(input);
    const footerTrigger = document.querySelector<HTMLButtonElement>(
      '[data-slot="combobox-content"] .border-t button'
    );
    expect(footerTrigger).not.toBeNull();
    await userEvent.click(footerTrigger!);
    await vi.waitFor(() => {
      const upstreamOpt = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
        el.textContent?.trim().startsWith('upstream')
      );
      expect(upstreamOpt).not.toBeUndefined();
    });
    const upstreamChoice = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]')
    ).find((el) => el.textContent?.trim().startsWith('upstream'));
    await userEvent.click(upstreamChoice!);
    await vi.waitFor(() => {
      const labels = Array.from(document.querySelectorAll('[role="option"]')).map((el) =>
        el.textContent?.trim()
      );
      expect(labels).toEqual(['upstream/main', 'upstream/upstream-only']);
    });

    // Local tab preserves plain local branch name distinct from origin/main
    const localTab = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-slot="combobox-content"] button')
    ).find((b) => b.textContent?.trim().startsWith('Local'));
    expect(localTab).not.toBeUndefined();
    await userEvent.click(localTab!);
    await vi.waitFor(() => {
      const labels = Array.from(document.querySelectorAll('[role="option"]')).map((el) =>
        el.textContent?.trim()
      );
      expect(labels).toEqual(['main', 'café']);
    });
    const localMainOption = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]')
    ).find((el) => el.textContent?.trim() === 'main');
    await userEvent.click(localMainOption!);
    await waitForPopupDetached();

    expect(onSelect).toHaveBeenLastCalledWith({
      type: 'local',
      branch: 'main',
      remote: ORIGIN_REMOTE,
    });
    expect(trigger.textContent?.trim()).toBe('main');
  });

  it('handles refresh while open without scroll snapping or selecting an adjacent branch', async () => {
    const { branches, initialValue } = buildLargeBranchFixture(240);
    const onSelect = vi.fn();
    let refreshCount = 0;

    const handleRefresh = vi.fn(
      (setBranches: React.Dispatch<React.SetStateAction<GitBranchRef[]>>) => {
        const batch = refreshCount;
        refreshCount += 1;
        const added: GitBranchRef[] = Array.from({ length: 5 }, (_, idx) => ({
          type: 'remote',
          branch: `aaa-refreshed-${batch}-${idx}`,
          remote: ORIGIN_REMOTE,
        }));
        setBranches((prev) =>
          [
            ...prev.filter((b) => !(b.type === 'remote' && b.branch === 'aaa-sorted-insert')),
            ...added,
          ].sort((a, b) => a.branch.localeCompare(b.branch))
        );
      }
    );

    await renderAndOpen({
      initialBranches: branches,
      initialValue,
      onSelect,
      onRefresh: handleRefresh,
    });

    // User scrolls manually into the middle of the list.
    const viewport = getListboxViewport();
    viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: 2000, bubbles: true }));
    viewport.scrollTop = 2400;
    viewport.dispatchEvent(new Event('scroll'));

    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBeGreaterThanOrEqual(2000);
      const visibleTexts = Array.from(document.querySelectorAll('[role="option"]')).map((el) =>
        el.textContent?.trim()
      );
      expect(visibleTexts.some((t) => t?.includes('team-'))).toBe(true);
    });

    const scrollBeforeRefresh = viewport.scrollTop;

    // Trigger real Refresh button while the popup stays open and prepends new items.
    const refreshBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh branches"]'
    );
    expect(refreshBtn).not.toBeNull();
    await userEvent.click(refreshBtn!);

    expect(handleRefresh).toHaveBeenCalledTimes(1);
    expect(refreshCount).toBe(1);

    // Wait a couple frames and verify the viewport did not snap back to the selected row near top.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(viewport.scrollTop).toBeGreaterThanOrEqual(scrollBeforeRefresh - 200);

    // Click a specific currently visible branch and verify exact branch identity (not shifted neighbor).
    const visibleOptions = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]')
    ).filter((el) => isElementVisibleInViewport(el, viewport) && !el.hasAttribute('data-disabled'));
    const chosen = visibleOptions[Math.floor(visibleOptions.length / 2)];
    expect(chosen).toBeDefined();
    const chosenLabel = chosen!.textContent?.trim() ?? '';
    expect(chosenLabel).toMatch(/^origin\//);

    await userEvent.click(chosen!);
    await waitForPopupDetached();

    expect(onSelect).toHaveBeenCalledTimes(1);
    const picked = onSelect.mock.calls[0]?.[0] as GitBranchRef;
    expect(picked.type).toBe('remote');
    expect(`origin/${picked.branch}`).toBe(chosenLabel);

    // Reopen, shift the list with another refresh while open, and confirm Enter picks the exact highlighted row.
    await openTrigger();
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{ArrowDown}');
    const secondRefreshBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh branches"]'
    );
    await userEvent.click(secondRefreshBtn!);
    expect(refreshCount).toBe(2);

    let activeLabelAfterRefresh = '';
    await vi.waitFor(() => {
      const input = getSearchInput();
      const activeId = input.getAttribute('aria-activedescendant');
      expect(activeId).toBeTruthy();
      const activeEl = document.getElementById(activeId!);
      expect(activeEl).not.toBeNull();
      expect(activeEl?.hasAttribute('data-highlighted')).toBe(true);
      activeLabelAfterRefresh = activeEl!.textContent?.trim() ?? '';
      expect(activeLabelAfterRefresh).toMatch(/^origin\//);
    });
    getSearchInput().focus();
    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();

    expect(onSelect).toHaveBeenCalledTimes(2);
    const pickedByKeyboard = onSelect.mock.calls[1]?.[0] as GitBranchRef;
    expect(pickedByKeyboard.type).toBe('remote');
    expect(`origin/${pickedByKeyboard.branch}`).toBe(activeLabelAfterRefresh);
  });

  it('clears search cleanly when immediately reopened after a selection without waiting for exit unmount', async () => {
    const { branches, initialValue } = buildLargeBranchFixture(240);
    const onSelect = vi.fn();

    const trigger = await renderAndOpen({ initialBranches: branches, initialValue, onSelect });
    await userEvent.type(getSearchInput(), 'zzz-distant-target');
    await vi.waitFor(() => {
      const opt = document.querySelector('[role="option"]');
      expect(opt?.textContent?.trim()).toBe('origin/zzz-distant-target');
    });

    const targetOpt = document.querySelector<HTMLElement>('[role="option"]');
    // Select and immediately click trigger again (mid-exit animation, before popup unmounts).
    await userEvent.click(targetOpt!);
    await userEvent.click(trigger);

    await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        'input[placeholder="Search branches"]'
      );
      expect(input).not.toBeNull();
      expect(input?.value).toBe('');
      const options = document.querySelectorAll('[role="option"]');
      expect(options.length).toBeGreaterThan(1);
      expect(options[0]?.getAttribute('aria-setsize')).toBe('240');
      const selected = document.querySelector('[role="option"][aria-selected="true"]');
      expect(selected?.textContent?.trim()).toBe('origin/zzz-distant-target');
    });

    // Verify typing a brand-new search immediately after fast reopen works cleanly.
    await userEvent.type(getSearchInput(), 'aaa-sorted-insert');
    await vi.waitFor(() => {
      const options = document.querySelectorAll('[role="option"]');
      expect(options.length).toBe(1);
      expect(options[0]?.textContent?.trim()).toBe('origin/aaa-sorted-insert');
    });
    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();

    expect(onSelect).toHaveBeenLastCalledWith({
      type: 'remote',
      branch: 'aaa-sorted-insert',
      remote: ORIGIN_REMOTE,
    });
  });

  it('keeps small lists unvirtualized and active rows visible across leading refreshes without scroll snapping', async () => {
    const { branches, initialValue } = buildLargeBranchFixture(16);
    const onSelect = vi.fn();

    await renderAndOpen({ initialBranches: branches, initialValue, onSelect });
    await vi.waitFor(() => {
      const options = document.querySelectorAll('[role="option"]');
      expect(options.length).toBe(16);
      expect(options[0]?.hasAttribute('aria-setsize')).toBe(false);
    });

    await userEvent.type(getSearchInput(), 'cafe');
    await vi.waitFor(() => {
      const labels = Array.from(document.querySelectorAll('[role="option"]')).map((el) =>
        el.textContent?.trim()
      );
      expect(labels).toEqual(['origin/_reserve/café-slot', 'origin/café', 'origin/café-v2']);
    });

    const getActiveOption = () =>
      document.getElementById(getSearchInput().getAttribute('aria-activedescendant') ?? '');
    const makeTopics = (
      count: number,
      leading: boolean,
      includeRemote: boolean
    ): GitBranchRef[] => [
      ...(leading ? [{ type: 'local' as const, branch: 'a-new' }] : []),
      ...Array.from({ length: count }, (_, i): GitBranchRef => ({
        type: 'local',
        branch: `topic-${String(i).padStart(3, '0')}`,
      })),
      ...(includeRemote
        ? [{ type: 'remote' as const, branch: 'main', remote: ORIGIN_REMOTE }]
        : []),
    ];
    const setBranchesRef: React.MutableRefObject<React.Dispatch<
      React.SetStateAction<GitBranchRef[]>
    > | null> = { current: null };

    // 100 -> 99 visible locals (101 -> 100 total) and truly small 20 -> 19 list: removing leading
    // a-new must keep the active row fully visible before Enter (both with and without ArrowDown).
    for (const [count, selectedName, withDown, expectedBranch, includeRemote] of [
      [99, 'topic-087', false, 'topic-088', true],
      [99, 'topic-087', true, 'topic-089', true],
      [19, 'topic-015', false, 'topic-016', false],
    ] as const) {
      const edgeSelect = vi.fn();
      root.unmount();
      host.replaceChildren();
      root = createRoot(host);
      await renderAndOpen({
        initialBranches: makeTopics(count, true, includeRemote),
        initialValue: { type: 'local', branch: selectedName },
        onSelect: edgeSelect,
        setBranchesRef,
      });
      await vi.waitFor(() => {
        const activeEl = getActiveOption();
        expect(activeEl?.textContent?.trim()).toBe(selectedName);
        expect(isElementFullyVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
      });
      if (withDown) {
        await userEvent.keyboard('{ArrowDown}');
        await vi.waitFor(() => {
          expect(getActiveOption()?.textContent?.trim()).toBe('topic-088');
        });
      }

      setBranchesRef.current!(makeTopics(count, false, includeRemote));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      await vi.waitFor(() => {
        const activeEl = getActiveOption();
        expect(activeEl?.textContent?.trim()).toBe(expectedBranch);
        expect(activeEl?.hasAttribute('data-highlighted')).toBe(true);
        expect(isElementFullyVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
      });

      await userEvent.keyboard('{Enter}');
      await waitForPopupDetached();
      expect(edgeSelect).toHaveBeenCalledTimes(1);
      expect(edgeSelect).toHaveBeenLastCalledWith({ type: 'local', branch: expectedBranch });
    }

    // Reopen the small list, scroll away manually, and confirm a later refresh does not snap scroll.
    await openTrigger();
    const vp = getListboxViewport();
    await vi.waitFor(() => expect(vp.scrollTop).toBeGreaterThan(150));
    vp.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }));
    vp.scrollTop = 0;
    vp.dispatchEvent(new Event('scroll'));
    setBranchesRef.current!(makeTopics(19, true, false));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(vp.scrollTop).toBe(0);
    await userEvent.keyboard('{ArrowDown}');
    await vi.waitFor(() => {
      const activeEl = getActiveOption();
      expect(activeEl).not.toBeNull();
      expect(isElementFullyVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });
  });

  it('preserves active visible local row, focus, and Enter across repeated 100<->101 remote-only refreshes', async () => {
    const makeLocalPlusRemotes = (remoteCount: number): GitBranchRef[] => [
      ...Array.from({ length: 99 }, (_, i): GitBranchRef => ({
        type: 'local',
        branch: `topic-${String(i).padStart(3, '0')}`,
      })),
      ...Array.from({ length: remoteCount }, (_, i): GitBranchRef => ({
        type: 'remote',
        branch: `remote-${i}`,
        remote: ORIGIN_REMOTE,
      })),
    ];

    const onSelect = vi.fn();
    let updateBranches: React.Dispatch<React.SetStateAction<GitBranchRef[]>> | null = null;

    function ThresholdHarness({ initialRemotes }: { initialRemotes: number }) {
      const [branches, setBranches] = useState<GitBranchRef[]>(() =>
        makeLocalPlusRemotes(initialRemotes)
      );
      const [value, setValue] = useState<GitBranchRef>({ type: 'local', branch: 'topic-000' });
      updateBranches = setBranches;
      return (
        <div style={{ padding: 24, width: 420 }}>
          <BranchSelector
            branches={branches}
            value={value}
            onValueChange={(next) => {
              setValue(next);
              onSelect(next);
            }}
          />
        </div>
      );
    }

    // Direction 1: start at 100 total (99 local + 1 remote), wrap ArrowUp to topic-098,
    // then cross 100 -> 101 -> 100 -> 101 with remote-only updates while local list is unchanged.
    root.render(<ThresholdHarness initialRemotes={1} />);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-slot="combobox-trigger"]')).not.toBeNull();
    });

    await openTrigger();
    await vi.waitFor(() => {
      expect(
        document.querySelector('[role="option"][aria-selected="true"]')?.textContent?.trim()
      ).toBe('topic-000');
    });

    await userEvent.keyboard('{ArrowUp}');
    await vi.waitFor(() => {
      const input = getSearchInput();
      const activeEl = document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
      expect(activeEl?.textContent?.trim()).toBe('topic-098');
      expect(activeEl?.hasAttribute('data-highlighted')).toBe(true);
      expect(getListboxViewport().scrollTop).toBeGreaterThan(2000);
      expect(isElementVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });

    const scrollBefore = getListboxViewport().scrollTop;
    for (const remoteCount of [2, 1, 2]) {
      updateBranches!(makeLocalPlusRemotes(remoteCount));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      await vi.waitFor(() => {
        const input = getSearchInput();
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe('');
        const activeId = input.getAttribute('aria-activedescendant');
        expect(activeId).toBeTruthy();
        const activeEl = document.getElementById(activeId!);
        expect(activeEl).not.toBeNull();
        expect(activeEl?.textContent?.trim()).toBe('topic-098');
        expect(activeEl?.hasAttribute('data-highlighted')).toBe(true);
        const vp = getListboxViewport();
        expect(vp.scrollTop).toBeGreaterThanOrEqual(scrollBefore - 50);
        expect(isElementVisibleInViewport(activeEl!, vp)).toBe(true);
      });
    }

    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith({ type: 'local', branch: 'topic-098' });

    // Direction 2: start at 101 total (99 local + 2 remotes), wrap to topic-098, drop to 100 total.
    root.unmount();
    host.replaceChildren();
    root = createRoot(host);
    root.render(<ThresholdHarness initialRemotes={2} />);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-slot="combobox-trigger"]')).not.toBeNull();
    });

    await openTrigger();
    await userEvent.keyboard('{ArrowUp}');
    await vi.waitFor(() => {
      const activeEl = document.getElementById(
        getSearchInput().getAttribute('aria-activedescendant') ?? ''
      );
      expect(activeEl?.textContent?.trim()).toBe('topic-098');
      expect(isElementVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });

    updateBranches!(makeLocalPlusRemotes(1));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await vi.waitFor(() => {
      const input = getSearchInput();
      expect(document.activeElement).toBe(input);
      const activeEl = document.getElementById(input.getAttribute('aria-activedescendant') ?? '');
      expect(activeEl?.textContent?.trim()).toBe('topic-098');
      expect(activeEl?.hasAttribute('data-highlighted')).toBe(true);
      expect(isElementVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });

    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith({ type: 'local', branch: 'topic-098' });
  });

  it('preserves active visible row and keyboard navigation when the active tab crosses 100<->101', async () => {
    const makeLocals = (count: number): GitBranchRef[] =>
      Array.from({ length: count }, (_, i): GitBranchRef => ({
        type: 'local',
        branch: `topic-${String(i).padStart(3, '0')}`,
      }));

    const onSelect = vi.fn();
    let updateBranches: React.Dispatch<React.SetStateAction<GitBranchRef[]>> | null = null;

    function ActiveCrossingHarness() {
      const [branches, setBranches] = useState<GitBranchRef[]>(() => makeLocals(100));
      const [value, setValue] = useState<GitBranchRef>({ type: 'local', branch: 'topic-000' });
      updateBranches = setBranches;
      return (
        <div style={{ padding: 24, width: 420 }}>
          <BranchSelector
            branches={branches}
            value={value}
            onValueChange={(next) => {
              setValue(next);
              onSelect(next);
            }}
          />
        </div>
      );
    }

    root.render(<ActiveCrossingHarness />);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-slot="combobox-trigger"]')).not.toBeNull();
    });

    await openTrigger();
    await userEvent.keyboard('{ArrowUp}');
    await vi.waitFor(() => {
      const activeEl = document.getElementById(
        getSearchInput().getAttribute('aria-activedescendant') ?? ''
      );
      expect(activeEl?.textContent?.trim()).toBe('topic-099');
      expect(isElementVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });

    // Cross 100 -> 101 on active tab: virtualizes while keeping topic-099 visible and ArrowDown reaching topic-100.
    updateBranches!(makeLocals(101));
    await vi.waitFor(() => {
      const options = document.querySelectorAll('[role="option"]');
      expect(options.length).toBeLessThan(40);
      expect(options[0]?.getAttribute('aria-setsize')).toBe('101');
      const activeEl = document.getElementById(
        getSearchInput().getAttribute('aria-activedescendant') ?? ''
      );
      expect(activeEl?.textContent?.trim()).toBe('topic-099');
      expect(isElementVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });

    await userEvent.keyboard('{ArrowDown}');
    await vi.waitFor(() => {
      const activeEl = document.getElementById(
        getSearchInput().getAttribute('aria-activedescendant') ?? ''
      );
      expect(activeEl?.textContent?.trim()).toBe('topic-100');
      expect(isElementVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });

    // Step back to topic-099, then cross downward 101 -> 100: row stays visible and Enter selects it.
    await userEvent.keyboard('{ArrowUp}');
    await vi.waitFor(() => {
      const activeEl = document.getElementById(
        getSearchInput().getAttribute('aria-activedescendant') ?? ''
      );
      expect(activeEl?.textContent?.trim()).toBe('topic-099');
    });

    updateBranches!(makeLocals(100));
    await vi.waitFor(() => {
      const options = document.querySelectorAll('[role="option"]');
      expect(options.length).toBe(100);
      const activeEl = document.getElementById(
        getSearchInput().getAttribute('aria-activedescendant') ?? ''
      );
      expect(activeEl?.textContent?.trim()).toBe('topic-099');
      expect(isElementVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });

    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith({ type: 'local', branch: 'topic-099' });
  });

  it('bounds mounted rows when delayed inventory jumps from empty or small to a large list while open', async () => {
    const large = buildLargeBranchFixture(240);
    const small = buildLargeBranchFixture(16);
    const onSelect = vi.fn();
    let updateBranches: React.Dispatch<React.SetStateAction<GitBranchRef[]>> | null = null;

    function DelayedHarness({ initial }: { initial: GitBranchRef[] }) {
      const [branches, setBranches] = useState<GitBranchRef[]>(initial);
      const [value, setValue] = useState<GitBranchRef | undefined>(large.initialValue);
      updateBranches = setBranches;
      return (
        <div style={{ padding: 24, width: 420 }}>
          <BranchSelector
            branches={branches}
            value={value}
            onValueChange={(next) => {
              setValue(next);
              onSelect(next);
            }}
            remotes={[ORIGIN_REMOTE, UPSTREAM_REMOTE]}
            selectedRemoteName={ORIGIN_REMOTE.name}
          />
        </div>
      );
    }

    // 1. Empty (0) -> large (240) while open stays bounded and supports ArrowUp wraparound across all 240.
    root.render(<DelayedHarness initial={[]} />);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-slot="combobox-trigger"]')).not.toBeNull();
    });
    await openTrigger();

    let maxObserved = 0;
    const obs = new MutationObserver(() => {
      const c = document.querySelectorAll('[role="option"]').length;
      if (c > maxObserved) maxObserved = c;
    });
    obs.observe(document.body, { childList: true, subtree: true });
    try {
      updateBranches!(large.branches);
      await vi.waitFor(() => {
        const options = document.querySelectorAll('[role="option"]');
        expect(options.length).toBeGreaterThan(0);
        expect(options.length).toBeLessThan(40);
        expect(options[0]?.getAttribute('aria-setsize')).toBe('240');
      });
      expect(maxObserved).toBeGreaterThan(0);
      expect(maxObserved).toBeLessThan(40);
    } finally {
      obs.disconnect();
    }

    // Verify listRef length is intact: ArrowDown lands on first enabled row, then ArrowUp wraps
    // directly to zzz-distant-target at index 239 (not a truncated virtual window).
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{ArrowUp}');
    await vi.waitFor(() => {
      const activeEl = document.getElementById(
        getSearchInput().getAttribute('aria-activedescendant') ?? ''
      );
      expect(activeEl?.textContent?.trim()).toBe('origin/zzz-distant-target');
      expect(isElementVisibleInViewport(activeEl!, getListboxViewport())).toBe(true);
    });
    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();
    expect(onSelect).toHaveBeenLastCalledWith({
      type: 'remote',
      branch: 'zzz-distant-target',
      remote: ORIGIN_REMOTE,
    });

    // 2. Small (16) -> large (240) while open also stays bounded on arrival.
    root.unmount();
    host.replaceChildren();
    root = createRoot(host);
    root.render(<DelayedHarness initial={small.branches} />);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-slot="combobox-trigger"]')).not.toBeNull();
    });
    await openTrigger();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[role="option"]').length).toBe(16);
    });

    maxObserved = 0;
    const obs2 = new MutationObserver(() => {
      const c = document.querySelectorAll('[role="option"]').length;
      if (c > maxObserved) maxObserved = c;
    });
    obs2.observe(document.body, { childList: true, subtree: true });
    try {
      updateBranches!(large.branches);
      await vi.waitFor(() => {
        const options = document.querySelectorAll('[role="option"]');
        expect(options.length).toBeGreaterThan(0);
        expect(options.length).toBeLessThan(40);
        expect(options[0]?.getAttribute('aria-setsize')).toBe('240');
      });
      expect(maxObserved).toBeLessThan(40);
    } finally {
      obs2.disconnect();
    }
  });

  it('matches and selects a large-list branch across a shared miss-prefix boundary', async () => {
    const { branches, initialValue } = buildLargeBranchFixture(240);
    const onSelect = vi.fn();
    const overlapBranches: GitBranchRef[] = [
      ...branches,
      { type: 'remote', branch: 'zzz-overlap-prefix-aba', remote: ORIGIN_REMOTE },
      { type: 'remote', branch: 'zzz-overlap-prefix-abc', remote: ORIGIN_REMOTE },
    ];

    const trigger = await renderAndOpen({
      initialBranches: overlapBranches,
      initialValue,
      onSelect,
    });
    await userEvent.type(getSearchInput(), 'abc');
    await vi.waitFor(() => {
      const options = document.querySelectorAll('[role="option"]');
      expect(options.length).toBe(1);
      expect(options[0]?.textContent?.trim()).toBe('origin/zzz-overlap-prefix-abc');
      expect(options[0]?.hasAttribute('data-highlighted')).toBe(true);
    });
    await userEvent.keyboard('{Enter}');
    await waitForPopupDetached();

    expect(onSelect).toHaveBeenLastCalledWith({
      type: 'remote',
      branch: 'zzz-overlap-prefix-abc',
      remote: ORIGIN_REMOTE,
    });
    expect(trigger.textContent?.trim()).toBe('origin/zzz-overlap-prefix-abc');
  });
});
