/**
 * PaneSizingContext — PTY sizing bridge for a pane.
 *
 * Reads the nearest PaneDimensionProvider (mounted by SplitPane) and drives a
 * single per-pane resize controller shared across all terminals in the pane.
 * Consumed by use-pty.ts via usePaneSizingContext().
 */

import { createContext, useContext, type ReactNode } from 'react';
import {
  usePtyPaneResize,
  type PtyPaneResizeControls,
} from '@core/features/terminals/browser/pty/use-pty-pane-resize';
import { usePaneDimensions } from '@core/primitives/workbench-shell/browser/tabs/pane-dimension-provider';

const PaneSizingContext = createContext<PtyPaneResizeControls | null>(null);

/** The pane's resize controls, or null outside a PaneDimensionProvider. */
export function usePaneSizingContext(): PtyPaneResizeControls | null {
  return useContext(PaneSizingContext);
}

// ── Provider ──────────────────────────────────────────────────────────────────

export function PaneSizingContextProvider({
  sessionIds,
  bottomPadding = 0,
  children,
}: {
  sessionIds: string[];
  /**
   * Extra bottom inset (px) subtracted from the measured content height before
   * the grid calculation. Use this to account for chrome that sits inside the
   * measured region but below the terminal (e.g. the conversations ContextBar).
   */
  bottomPadding?: number;
  children: ReactNode;
}) {
  const dims = usePaneDimensions();
  const controls = usePtyPaneResize(sessionIds, dims?.sink ?? null, bottomPadding);

  return (
    <PaneSizingContext.Provider value={dims ? controls : null}>
      {children}
    </PaneSizingContext.Provider>
  );
}
