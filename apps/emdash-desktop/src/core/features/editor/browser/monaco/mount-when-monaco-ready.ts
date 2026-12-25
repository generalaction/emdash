import type * as monaco from 'monaco-editor';
import { monacoBootstrap } from './monaco-bootstrap';

/**
 * Runs `mount` as soon as Monaco is loaded: at once, or when the bootstrap finishes, since the
 * app renders before Monaco has loaded. The returned cleanup cancels a mount still waiting, or
 * runs the cleanup `mount` returned.
 */
export function mountWhenMonacoReady(
  mount: (m: typeof monaco) => (() => void) | undefined
): () => void {
  let cancelled = false;
  let cleanup: (() => void) | undefined;
  const loaded = monacoBootstrap.getMonaco();
  if (loaded) {
    cleanup = mount(loaded);
  } else {
    void monacoBootstrap.init().then(
      (m) => {
        if (!cancelled) cleanup = mount(m);
      },
      () => {
        // The renderer bootstrap logs a failed load; there is nothing to mount.
      }
    );
  }
  return () => {
    cancelled = true;
    cleanup?.();
  };
}
