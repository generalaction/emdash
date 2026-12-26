import type React from 'react';

/**
 * A single actionable entry in a tab context menu (close, rename, …).
 * Renderer-local type — not part of the engine authoring contract.
 */
export interface TabCommand {
  id: string;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  /** Shows the shortcut bound to this contributed command. */
  shortcut?: { readonly commandId: string };
  run(): void | Promise<void>;
}
