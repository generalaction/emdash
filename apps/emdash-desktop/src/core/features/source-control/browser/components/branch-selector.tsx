import { Combobox as ComboboxPrimitive } from '@base-ui/react/combobox';
import { Badge, Combobox, InputGroup, ToggleGroup, Tooltip } from '@emdash/ui/react/primitives';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import { GitBranch, RefreshCw } from 'lucide-react';
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  filterBranchesForPicker,
  getBranchLabel,
  prioritizeExactBranchItems,
  type BranchLabelRemoteMode,
} from '@core/features/source-control/api/browser/components/branch-selector-utils';
import { RemoteSelector } from '@core/features/source-control/contributions/browser/remote-selector';
import type { GitBranchRef, GitRemote } from '@core/primitives/git/api';
import { cn } from '@core/primitives/styling/browser/cn';

type BranchSelectorTab = 'local' | 'remote';
export {
  getBranchLabel,
  type BranchLabelRemoteMode,
} from '@core/features/source-control/api/browser/components/branch-selector-utils';

const VIRTUALIZE_THRESHOLD = 100;
const DEFAULT_VIEWPORT_RECT = { width: 320, height: 288 };
const estimateRowHeight = () => 32;
// Prefer pre-transform CSS layout height so popup entry scale animations do not distort cached row sizes.
const measureRowHeight = (el: Element, entry?: ResizeObserverEntry) =>
  entry?.borderBoxSize?.[0]?.blockSize ||
  (el instanceof HTMLElement ? el.offsetHeight : el.getBoundingClientRect().height);

interface BranchOption {
  value: GitBranchRef;
  label: string;
  key: string;
  disabled: boolean;
  lcpPrev: number;
  lcsPrev: number;
}

function commonPrefixLength(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  let i = 0;
  while (i < minLen && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

function commonSuffixLength(a: string, b: string): number {
  const aLen = a.length;
  const bLen = b.length;
  const minLen = Math.min(aLen, bLen);
  let i = 0;
  while (i < minLen && a.charCodeAt(aLen - 1 - i) === b.charCodeAt(bLen - 1 - i)) i += 1;
  return i;
}

// Base UI 1.5 `contains` tests every query-length UTF-16 window with the pinned
// Intl.Collator via `startsWith(window, query)` when `window.length === query.length`.
// Within one pass for an identical query:
// 1. A label with the same UTF-16 window at the last match's winning index must match.
// 2. Windows wholly inside a shared UTF-16 prefix with the previous miss already failed;
//    starting at `max(0, shared - query.length + 1)` preserves every crossing window.
function filterBranchOptions(
  options: readonly BranchOption[],
  query: string,
  startsWith: (text: string, query: string) => boolean
): BranchOption[] {
  const queryLen = query.length;
  const matches: BranchOption[] = [];
  let missedLabel = '';
  let missedIdx = -2;
  let hitLabel = '';
  let hitStart = -1;

  for (let idx = 0; idx < options.length; idx += 1) {
    const option = options[idx];
    const label = option.label;
    const maxStart = label.length - queryLen;
    if (maxStart < 0) continue;

    if (hitStart >= 0 && hitStart <= maxStart) {
      let k = 0;
      while (k < queryLen && label.charCodeAt(hitStart + k) === hitLabel.charCodeAt(hitStart + k)) {
        k += 1;
      }
      if (k === queryLen) {
        matches.push(option);
        continue;
      }
    }

    const adjacentMiss = missedIdx === idx - 1;
    const sharedPrefix = adjacentMiss ? option.lcpPrev : commonPrefixLength(label, missedLabel);
    const sharedSuffix = adjacentMiss ? option.lcsPrev : commonSuffixLength(label, missedLabel);
    const start = Math.max(0, sharedPrefix - queryLen + 1);
    const end =
      sharedSuffix >= queryLen ? Math.min(maxStart, label.length - sharedSuffix - 1) : maxStart;

    let matched = false;
    for (let i = start; i <= end; i += 1) {
      if (startsWith(label.slice(i, i + queryLen), query)) {
        matched = true;
        hitLabel = label;
        hitStart = i;
        break;
      }
    }

    if (matched) {
      matches.push(option);
    } else {
      missedLabel = label;
      missedIdx = idx;
    }
  }

  return matches;
}

function getBranchKey(branch: GitBranchRef): string {
  return branch.type === 'remote'
    ? `remote:${branch.remote.name}/${branch.branch}`
    : `local:${branch.branch}`;
}

function isBranchRefEqual(a: GitBranchRef, b: GitBranchRef): boolean {
  if (a.type !== b.type || a.branch !== b.branch) return false;
  return a.type === 'remote' && b.type === 'remote' ? a.remote.name === b.remote.name : true;
}

function isBranchOptionEqual(a: BranchOption, b: BranchOption): boolean {
  return isBranchRefEqual(a.value, b.value);
}

function findScrollViewport(listElement: HTMLElement | null): HTMLElement | null {
  for (
    let el = listElement?.parentElement ?? null;
    el && el !== document.body;
    el = el.parentElement
  ) {
    const overflowY = getComputedStyle(el).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return el;
  }
  return listElement?.parentElement ?? null;
}

// Before Floating UI writes `--available-height`, a `max-height` referencing it computes to
// `none` and exposes the full virtual height. Cap to the default height until resolved.
function observeViewportRect<T extends Element>(
  instance: Parameters<typeof observeElementRect<T>>[0],
  cb: Parameters<typeof observeElementRect<T>>[1]
) {
  return observeElementRect(instance, (rect) => {
    const el = instance.scrollElement;
    const unresolved = !el || getComputedStyle(el).maxHeight === 'none' || rect.height === 0;
    cb({
      width: rect.width,
      height: unresolved
        ? Math.min(rect.height || DEFAULT_VIEWPORT_RECT.height, DEFAULT_VIEWPORT_RECT.height)
        : rect.height,
    });
  });
}

function BranchList({
  open,
  shouldVirtualize,
  selectedValue,
  hasQuery,
  syncKey,
  highlightedIndexRef,
  scrollToHighlightedRef,
}: {
  open: boolean;
  shouldVirtualize: boolean;
  selectedValue: GitBranchRef | undefined;
  hasQuery: boolean;
  syncKey: string;
  highlightedIndexRef: React.MutableRefObject<number | null>;
  scrollToHighlightedRef: React.MutableRefObject<((index: number | null) => void) | null>;
}) {
  const filteredItems = ComboboxPrimitive.useFilteredItems<BranchOption>();
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
  const latestRef = useRef({ filteredItems, selectedValue, hasQuery });
  latestRef.current = { filteredItems, selectedValue, hasQuery };
  const keyboardIndexRef = useRef<number | null>(null);
  const prevSyncRef = useRef({
    open: false,
    syncKey: '',
    hasItems: false,
    shouldVirtualize: false,
  });

  const handleListRef = useCallback(
    (node: HTMLDivElement | null) => setScrollElement(findScrollViewport(node)),
    []
  );
  const getScrollElement = useCallback(() => scrollElement, [scrollElement]);
  const getInitialOffset = useCallback(() => scrollElement?.scrollTop ?? 0, [scrollElement]);
  const getItemKey = useCallback(
    (index: number) => {
      const item = filteredItems[index];
      return item ? item.key : index;
    },
    [filteredItems]
  );

  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? filteredItems.length : 0,
    getScrollElement,
    getItemKey,
    estimateSize: estimateRowHeight,
    overscan: 8,
    initialOffset: getInitialOffset,
    initialRect: DEFAULT_VIEWPORT_RECT,
    observeElementRect: observeViewportRect,
    measureElement: measureRowHeight,
    useAnimationFrameWithResizeObserver: true,
    // Combobox.List adds 2px on either side of the virtual content.
    scrollPaddingEnd: 4,
    enabled: open && shouldVirtualize,
  });

  useLayoutEffect(() => {
    if (!open || !shouldVirtualize || !scrollElement) return;
    // Replace a still-reconciling index with the current offset on direct input.
    const cancel = () => {
      keyboardIndexRef.current = null;
      virtualizer.scrollToOffset(scrollElement.scrollTop);
    };
    const controller = new AbortController();
    const options = { passive: true, signal: controller.signal };
    scrollElement.addEventListener('wheel', cancel, options);
    scrollElement.addEventListener('pointerdown', cancel, options);
    scrollElement.addEventListener('touchstart', cancel, options);
    scrollToHighlightedRef.current = (index) => {
      if (index === null) cancel();
      else {
        keyboardIndexRef.current = index;
        virtualizer.scrollToIndex(index);
      }
    };
    return () => {
      controller.abort();
      scrollToHighlightedRef.current = null;
    };
  }, [open, shouldVirtualize, scrollElement, scrollToHighlightedRef, virtualizer]);

  const hasItems = filteredItems.length > 0;
  const virtualItems = shouldVirtualize ? virtualizer.getVirtualItems() : [];
  const totalSize = shouldVirtualize && hasItems ? virtualizer.getTotalSize() : 0;

  useLayoutEffect(() => {
    if (!open) {
      prevSyncRef.current = { open: false, syncKey: '', hasItems: false, shouldVirtualize: false };
      return;
    }
    if (!scrollElement) return;

    const prev = prevSyncRef.current;
    prevSyncRef.current = { open, syncKey, hasItems, shouldVirtualize };
    keyboardIndexRef.current = null;
    if (!hasItems) return;

    const isSameViewModeSwitch =
      prev.open &&
      prev.syncKey === syncKey &&
      prev.hasItems &&
      prev.shouldVirtualize !== shouldVirtualize;

    if (isSameViewModeSwitch) {
      if (shouldVirtualize) {
        const activeIndex = highlightedIndexRef.current;
        if (
          activeIndex !== null &&
          activeIndex >= 0 &&
          activeIndex < latestRef.current.filteredItems.length
        ) {
          virtualizer.scrollToIndex(activeIndex);
        }
        return;
      }
      const scrollHighlighted = () =>
        scrollElement
          .querySelector<HTMLElement>('[data-highlighted]')
          ?.scrollIntoView({ block: 'nearest' });
      scrollHighlighted();
      const ac = new AbortController();
      const cancel = () => ac.abort();
      const opts = { passive: true, once: true, signal: ac.signal } as const;
      scrollElement.addEventListener('wheel', cancel, opts);
      scrollElement.addEventListener('pointerdown', cancel, opts);
      scrollElement.addEventListener('touchstart', cancel, opts);
      const rafId = requestAnimationFrame(() => {
        if (!ac.signal.aborted) scrollHighlighted();
      });
      return () => {
        cancelAnimationFrame(rafId);
        ac.abort();
      };
    }

    if (shouldVirtualize) {
      const {
        filteredItems: items,
        selectedValue: selected,
        hasQuery: searching,
      } = latestRef.current;
      const selectedIndex =
        !searching && selected
          ? items.findIndex((item) => isBranchRefEqual(item.value, selected))
          : -1;
      if (selectedIndex > 0) {
        virtualizer.scrollToIndex(selectedIndex, { align: 'center' });
      } else {
        virtualizer.scrollToOffset(0);
      }
    }
  }, [open, scrollElement, syncKey, hasItems, shouldVirtualize, highlightedIndexRef, virtualizer]);

  // A measurement can move the viewport without changing the virtualizer's target
  // (e.g. a wrapped last row becomes penultimate). Recheck after layout commits.
  useLayoutEffect(() => {
    const index = keyboardIndexRef.current;
    if (index === null || !open || !scrollElement) return;
    if (
      index !== highlightedIndexRef.current ||
      !filteredItems[index] ||
      filteredItems[index].disabled
    ) {
      keyboardIndexRef.current = null;
      return;
    }
    const row = virtualItems.find((item) => item.index === index);
    if (!row || row.size > scrollElement.clientHeight) return;
    const target = virtualizer.getOffsetForIndex(index);
    if (target && target[1] !== 'auto' && Math.abs(target[0] - scrollElement.scrollTop) > 0.5) {
      virtualizer.scrollToIndex(index);
    }
  });

  return (
    <Combobox.List
      ref={handleListRef}
      style={
        shouldVirtualize && hasItems
          ? { position: 'relative', height: `${totalSize}px` }
          : undefined
      }
    >
      {shouldVirtualize
        ? virtualItems.map((virtualRow) => {
            const item = filteredItems[virtualRow.index];
            if (!item) return null;
            return (
              <Combobox.Item
                key={item.key}
                index={virtualRow.index}
                value={item}
                disabled={item.disabled}
                aria-setsize={filteredItems.length}
                aria-posinset={virtualRow.index + 1}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                {item.label}
              </Combobox.Item>
            );
          })
        : filteredItems.map((item, index) => (
            <Combobox.Item
              // Index keys align with Base UI's positional activeIndex so leading edits do not
              // trigger browser scroll anchoring away from the active row.
              key={index}
              index={index}
              value={item}
              disabled={item.disabled}
            >
              {item.label}
            </Combobox.Item>
          ))}
    </Combobox.List>
  );
}

interface BranchSelectorProps {
  branches: GitBranchRef[];
  value?: GitBranchRef;
  onValueChange: (value: GitBranchRef) => void;
  remoteOnly?: boolean;
  branchLabelRemote?: BranchLabelRemoteMode;
  trigger?: React.ReactNode;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  refreshDisabledReason?: string | null;
  observationKind?: 'fresh' | 'stale' | 'unavailable';
  remotes?: GitRemote[];
  selectedRemoteName?: string;
}

export function BranchSelector({
  branches,
  value,
  onValueChange,
  remoteOnly = false,
  branchLabelRemote = 'full',
  trigger,
  onRefresh,
  isRefreshing = false,
  refreshDisabledReason,
  observationKind = 'fresh',
  remotes,
  selectedRemoteName,
}: BranchSelectorProps) {
  const valueKey = value ? getBranchKey(value) : 'none:';
  const [tabOverride, setTabOverride] = useState<
    { tab: BranchSelectorTab; valueKey: string } | undefined
  >(undefined);
  const overriddenTab = tabOverride?.valueKey === valueKey ? tabOverride.tab : undefined;
  const tab = remoteOnly ? 'remote' : (overriddenTab ?? value?.type ?? 'local');
  const inputRef = useRef<HTMLInputElement>(null);
  const keepOpenForRemoteSelectRef = useRef(false);
  const closingRef = useRef(false);
  const highlightedIndexRef = useRef<number | null>(null);
  const scrollToHighlightedRef = useRef<((index: number | null) => void) | null>(null);
  const [open, setOpen] = useState(false);
  const [reopenKey, setReopenKey] = useState(0);
  const [inputValue, setInputValue] = useState('');
  const [draftRemoteName, setDraftRemoteName] = useState<string | undefined>(undefined);
  const showRemoteFooter = selectedRemoteName !== undefined;
  const activeRemoteName =
    showRemoteFooter && open ? (draftRemoteName ?? selectedRemoteName) : selectedRemoteName;
  // Defined exactly when the footer renders (selectedRemoteName is set).
  const footerRemoteName = activeRemoteName ?? selectedRemoteName;

  const localCount = useMemo(() => branches.filter((b) => b.type === 'local').length, [branches]);
  const remoteCount = useMemo(
    () =>
      branches.filter(
        (b) => b.type === 'remote' && (!showRemoteFooter || b.remote.name === activeRemoteName)
      ).length,
    [activeRemoteName, branches, showRemoteFooter]
  );

  const pickerBranches = useMemo(
    () => filterBranchesForPicker(branches, tab, showRemoteFooter ? activeRemoteName : undefined),
    [activeRemoteName, branches, showRemoteFooter, tab]
  );
  const shouldVirtualize = pickerBranches.length > VIRTUALIZE_THRESHOLD;

  const baseOptions = useMemo<BranchOption[]>(() => {
    let prevLabel = '';
    return pickerBranches.map((branch, idx) => {
      const label = getBranchLabel(branch, { remote: branchLabelRemote });
      const lcpPrev = idx > 0 ? commonPrefixLength(label, prevLabel) : 0;
      const lcsPrev = idx > 0 ? commonSuffixLength(label, prevLabel) : 0;
      prevLabel = label;
      return {
        value: branch,
        label,
        key: getBranchKey(branch),
        disabled: branch.branch.startsWith('_reserve'),
        lcpPrev,
        lcsPrev,
      };
    });
  }, [branchLabelRemote, pickerBranches]);

  const trimmedQuery = inputValue.trim();
  const { startsWith } = ComboboxPrimitive.useFilter();
  const filteredOptions = useMemo<BranchOption[]>(() => {
    if (!trimmedQuery) return baseOptions;
    const matched = filterBranchOptions(baseOptions, trimmedQuery, startsWith);
    return prioritizeExactBranchItems(
      matched,
      trimmedQuery,
      (option) => option.value,
      (option) => option.label
    );
  }, [baseOptions, startsWith, trimmedQuery]);

  const selectedOption = useMemo(
    () =>
      value
        ? {
            value,
            label: getBranchLabel(value, { remote: branchLabelRemote }),
            key: getBranchKey(value),
            disabled: value.branch.startsWith('_reserve'),
            lcpPrev: 0,
            lcsPrev: 0,
          }
        : undefined,
    [branchLabelRemote, value]
  );

  return (
    <Combobox.Root
      key={reopenKey}
      open={open}
      inputValue={inputValue}
      onInputValueChange={(nextInputValue: string, { reason }: { reason: string }) => {
        if (reason !== 'item-press') {
          highlightedIndexRef.current = null;
          setInputValue(nextInputValue);
        }
      }}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && keepOpenForRemoteSelectRef.current) {
          setOpen(true);
          return;
        }
        if (nextOpen) {
          // Reopening before the prior exit animation unmounts leaves Base UI's single-mode
          // closeQuery frozen; remount the combobox root only on that interrupted-close race.
          if (closingRef.current) {
            closingRef.current = false;
            setReopenKey((k) => k + 1);
          }
          setInputValue('');
          setDraftRemoteName(selectedRemoteName);
        } else {
          closingRef.current = true;
          highlightedIndexRef.current = null;
        }
        setOpen(nextOpen);
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) {
          closingRef.current = false;
          highlightedIndexRef.current = null;
          setInputValue('');
          setDraftRemoteName(undefined);
        }
      }}
      onItemHighlighted={(_highlighted, { reason, index }) => {
        highlightedIndexRef.current = index >= 0 ? index : null;
        if (!shouldVirtualize) return;
        if (reason === 'keyboard' && index >= 0) {
          scrollToHighlightedRef.current?.(index);
        } else if (reason === 'pointer') {
          scrollToHighlightedRef.current?.(null);
        }
      }}
      items={baseOptions}
      filteredItems={filteredOptions}
      filter={null}
      virtualized
      autoHighlight
      value={selectedOption}
      onValueChange={(v) => v !== null && onValueChange(v.value)}
      isItemEqualToValue={isBranchOptionEqual}
    >
      {trigger ?? (
        <Combobox.Trigger className="flex h-9 items-center justify-between rounded-md border border-border px-2.5 py-1 text-left text-sm outline-none hover:bg-muted/30">
          <div className="flex items-center gap-2 text-muted-foreground">
            <GitBranch />
            <Combobox.Value placeholder="Select a branch" />
          </div>
        </Combobox.Trigger>
      )}
      <Combobox.Content
        className={cn('min-w-(--anchor-width) border', showRemoteFooter ? 'pb-0' : 'pb-1')}
      >
        {observationKind === 'stale' ? (
          <p
            role="status"
            className="border-b border-border px-2.5 py-1.5 text-xs text-foreground-muted"
          >
            Showing previously observed branches
          </p>
        ) : null}
        {!remoteOnly && (
          <ToggleGroup.Root
            value={[tab]}
            onValueChange={([nextTab]) => {
              if (nextTab) {
                highlightedIndexRef.current = null;
                setTabOverride({ tab: nextTab as BranchSelectorTab, valueKey });
                inputRef.current?.focus();
              }
            }}
            className="flex w-full rounded-b-none border-b border-border bg-transparent"
          >
            <ToggleGroup.Item
              value="local"
              className="group flex flex-1 items-center gap-1 hover:bg-background-quaternary-1 data-pressed:bg-background-quaternary-2"
              disabled={localCount === 0}
            >
              Local
              <Badge>{localCount}</Badge>
            </ToggleGroup.Item>
            <ToggleGroup.Item
              value="remote"
              className="group flex flex-1 items-center gap-1 hover:bg-background-quaternary-1 data-pressed:bg-background-quaternary-2"
              disabled={remoteCount === 0}
            >
              Remote
              <Badge>{remoteCount}</Badge>
            </ToggleGroup.Item>
          </ToggleGroup.Root>
        )}
        <Combobox.Input
          showTrigger={false}
          placeholder="Search branches"
          inputRef={inputRef}
          rightAddon={
            onRefresh && (
              <Tooltip.Root>
                <Tooltip.Trigger
                  render={
                    <InputGroup.Button
                      className="text-foreground-muted hover:text-foreground"
                      onClick={() => {
                        if (!refreshDisabledReason) onRefresh();
                      }}
                      disabled={isRefreshing}
                      aria-disabled={!!refreshDisabledReason}
                      aria-description={refreshDisabledReason ?? undefined}
                      aria-label="Refresh branches"
                    >
                      <RefreshCw className={cn('size-3', isRefreshing && 'animate-spin')} />
                    </InputGroup.Button>
                  }
                />
                <Tooltip.Content>{refreshDisabledReason ?? 'Refresh branches'}</Tooltip.Content>
              </Tooltip.Root>
            )
          }
        />
        <BranchList
          open={open}
          shouldVirtualize={shouldVirtualize}
          selectedValue={value}
          hasQuery={inputValue.trim().length > 0}
          syncKey={`${tab}:${activeRemoteName ?? ''}:${inputValue.trim()}`}
          highlightedIndexRef={highlightedIndexRef}
          scrollToHighlightedRef={scrollToHighlightedRef}
        />
        <Combobox.Empty>
          {observationKind === 'unavailable'
            ? 'Branches unavailable'
            : branches.length === 0
              ? 'no branches exist'
              : 'no results'}
        </Combobox.Empty>
        {footerRemoteName !== undefined && (
          <div className="border-t border-border">
            <RemoteSelector
              remotes={remotes ?? []}
              value={footerRemoteName}
              onOpenChange={(nextOpen) => {
                keepOpenForRemoteSelectRef.current = true;
                if (nextOpen) {
                  setOpen(true);
                } else {
                  requestAnimationFrame(() => {
                    keepOpenForRemoteSelectRef.current = false;
                  });
                }
              }}
              onValueChange={(remoteName) => {
                keepOpenForRemoteSelectRef.current = true;
                highlightedIndexRef.current = null;
                setDraftRemoteName(remoteName);
                setTabOverride({ tab: 'remote', valueKey });
                setOpen(true);
                requestAnimationFrame(() => {
                  setOpen(true);
                  inputRef.current?.focus();
                  keepOpenForRemoteSelectRef.current = false;
                });
              }}
              appearance="control"
              className="h-7 w-full rounded-none border-0 bg-transparent px-3 text-sm shadow-none hover:bg-background-quaternary-1 focus-visible:ring-0"
              renderTrigger={(selected) => (
                <span className="min-w-0 flex-1 truncate text-left text-foreground-muted">
                  {selected?.label ?? activeRemoteName}
                </span>
              )}
            />
          </div>
        )}
      </Combobox.Content>
    </Combobox.Root>
  );
}
