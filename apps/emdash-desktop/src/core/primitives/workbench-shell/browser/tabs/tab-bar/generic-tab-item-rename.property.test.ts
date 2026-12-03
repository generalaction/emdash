// @vitest-environment jsdom
/**
 * Law: in each inline tab rename, whatever burst of edits, Enter, Escape and blur reaches the
 * input before it unmounts, the rename commits at most once; it commits the trimmed value of the
 * first Enter or blur when that comes before any Escape (and the value is non-empty and changed),
 * and nothing when Escape comes first.
 *
 * Guards no shipped fix. f5b5f6ac52 (Enter then blur committed twice; blur after Escape
 * committed) fixed the inline rename added earlier in the same PR (#2147, 6048998d23) before it
 * merged; 831b8451e7 and 5f576f1e92 are lint and styling commits. None is claimed.
 */
import fc from 'fast-check';
import { observable, runInAction } from 'mobx';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { TabHost } from '@core/primitives/workbench-shell/browser/tabs/core/tab-host';
import type { ResolvedTab } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { GenericTabItem } from './generic-tab-item';

vi.mock('./draggable-tab', () => ({
  DraggableTab: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./tab-context-menu', () => ({
  TabContextMenu: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../pane-context', () => ({
  usePaneContext: () => ({ isFocusedPane: true, pane: { focusActiveContent() {} } }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LABEL = 'Chat';

type InputEvent = { type: 'edit'; value: string } | { type: 'enter' | 'escape' | 'blur' };

const eventArb: fc.Arbitrary<InputEvent> = fc.oneof(
  fc.record({
    type: fc.constant('edit' as const),
    value: fc.constantFrom('', '  ', LABEL, ` ${LABEL} `, 'Renamed', ' Next  '),
  }),
  fc.record({ type: fc.constantFrom('enter' as const, 'escape' as const, 'blur' as const) })
);

/** What a rename session commits under the law, or undefined for nothing. */
function expectedCommit(events: InputEvent[]): string | undefined {
  let value = LABEL;
  for (const event of events) {
    if (event.type === 'edit') value = event.value;
    else if (event.type === 'escape') return undefined;
    else {
      const next = value.trim();
      return next && next !== LABEL ? next : undefined;
    }
  }
  return undefined;
}

function setValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatch(input: HTMLInputElement, event: InputEvent): void {
  if (event.type === 'edit') setValue(input, event.value);
  else if (event.type === 'blur')
    input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  else {
    const key = event.type === 'enter' ? 'Enter' : 'Escape';
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }
}

describe('GenericTabItem inline rename (property)', () => {
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

  it('commits each rename at most once, and never after Escape', { timeout }, async () => {
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(eventArb, { minLength: 1, maxLength: 5 }), {
          minLength: 1,
          maxLength: 3,
        }),
        async (sessions) => {
          vi.useFakeTimers();
          const container = document.createElement('div');
          document.body.appendChild(container);
          const root = createRoot(container);
          const commitRename = vi.fn();
          const host = observable(
            {
              renameRequest: null as { tabId: string; nonce: number } | null,
              clearRenameRequest() {
                this.renameRequest = null;
              },
              commitRename,
              setActiveTab() {},
              pin() {},
              requestCloseTab() {},
              signalActivateIntent() {},
            },
            { commitRename: false }
          );
          const tab = { tabId: 'tab-1', kind: 'acp-chat', isActive: true, isPreview: false };
          try {
            await act(async () =>
              root.render(
                createElement(GenericTabItem, {
                  tab: tab as unknown as ResolvedTab,
                  host: host as unknown as TabHost,
                  ctx: { viewId: 'view-1' },
                  label: LABEL,
                })
              )
            );
            for (const [index, events] of sessions.entries()) {
              await act(async () => {
                runInAction(() => {
                  host.renameRequest = { tabId: 'tab-1', nonce: index + 1 };
                });
              });
              await act(async () => {
                vi.runAllTimers();
              });
              const input = container.querySelector('input');
              expect(input, 'rename input shown').not.toBeNull();
              commitRename.mockClear();
              // The burst lands before React re-renders, as when Enter is followed by the
              // input losing focus.
              await act(async () => {
                for (const event of events) dispatch(input!, event);
              });
              // Whatever is left of the session ends with the input losing focus.
              const leftover = container.querySelector('input');
              if (leftover) {
                await act(async () => dispatch(leftover, { type: 'blur' }));
              }
              const expected = expectedCommit([...events, { type: 'blur' }]);
              expect(commitRename.mock.calls).toEqual(
                expected === undefined ? [] : [['tab-1', expected]]
              );
            }
          } finally {
            await act(async () => root.unmount());
            container.remove();
            vi.useRealTimers();
          }
        }
      ),
      { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
    );
  });
});
