import { useLayoutEffect, type RefObject } from 'react';

/**
 * Keeps keyboard focus in a terminal view across a session re-attach.
 *
 * Terminal views render their xterm only while the session is `ready`. Re-attaching after a Host
 * reconnect moves the session through `connecting`, which unmounts the xterm; focus then falls to
 * the document body and typing goes nowhere until the user clicks back in (#3452).
 *
 * Call this from a component rendered inside the mounted terminal subtree. When that subtree is
 * removed while focus is inside `container`, a refocus is marked pending; the view applies it once
 * its terminal is mounted again. React runs layout-effect cleanups of a removed subtree before it
 * detaches the subtree's DOM nodes, so `document.activeElement` still reflects the old focus here.
 */
export function useRetainedTerminalFocus(
  container: RefObject<HTMLElement | null>,
  focusPending: RefObject<boolean>
): void {
  useLayoutEffect(
    () => () => {
      const active = document.activeElement;
      if (active && active !== document.body && container.current?.contains(active)) {
        focusPending.current = true;
      }
    },
    [container, focusPending]
  );
}

/** Renders nothing; place it inside the mounted terminal subtree. */
export function RetainTerminalFocus({
  container,
  focusPending,
}: {
  container: RefObject<HTMLElement | null>;
  focusPending: RefObject<boolean>;
}): null {
  useRetainedTerminalFocus(container, focusPending);
  return null;
}
