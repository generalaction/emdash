import * as React from 'react';
import { useChordKeydown } from './use-chord-keydown';

/**
 * Wires the app's search-focus hotkey (Mod+F) to an input.
 * Returns a ref to attach to the input element (e.g. `@emdash/ui` SearchInput).
 */
export function useSearchFocusHotkeys(): React.RefObject<HTMLInputElement | null> {
  const inputRef = React.useRef<HTMLInputElement>(null);

  useChordKeydown('Mod+F', (event) => {
    event.preventDefault();
    inputRef.current?.focus();
  });

  return inputRef;
}
