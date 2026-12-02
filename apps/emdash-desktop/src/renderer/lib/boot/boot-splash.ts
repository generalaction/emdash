/**
 * Controller for the static boot splash that ships in index.html. The markup
 * and its theme-correct colors paint before any bundle executes; this module
 * only wires behavior: the watchdog escape hatch and the dismiss transition.
 */

const SPLASH_ID = 'boot-splash';
const ESCAPE_ID = 'boot-splash-escape';
/** Same 60 s as the main-process boot watchdog, measured from page load. */
export const SPLASH_ESCAPE_AFTER_MS = 60_000;

let escapeTimer: ReturnType<typeof setTimeout> | undefined;

function splashElement(): HTMLElement | null {
  return document.getElementById(SPLASH_ID);
}

/**
 * Subscribes the escape hatch to the main-process boot watchdog and wires its
 * actions. The hatch cannot ride the wire — a hung backend may never register
 * controllers — so both directions use direct preload channels.
 */
export function initBootSplash(): void {
  if (!splashElement()) return;
  window.electronAPI.onBootStuck(() => showBootSplashEscapeHatch());
  // The main watchdog disarms once the backend has started; a splash still up at
  // 60 s for any other reason (a stalled gate condition) gets the same escape.
  escapeTimer = window.setTimeout(
    showBootSplashEscapeHatch,
    Math.max(0, SPLASH_ESCAPE_AFTER_MS - performance.now())
  );
  document.getElementById('boot-splash-restart')?.addEventListener('click', () => {
    void window.electronAPI.requestBootEscape('restart');
  });
  document.getElementById('boot-splash-recovery')?.addEventListener('click', () => {
    void window.electronAPI.requestBootEscape('open-recovery');
  });
}

/**
 * Reveals the "taking too long" escape hatch. Called when the boot watchdog
 * trips, when the splash is still up 60 s after page load, or when the renderer
 * bootstrap fails fatally; a splash that has already lifted means the user has
 * real UI, so this becomes a no-op. Idempotent: a second caller changes nothing.
 */
export function showBootSplashEscapeHatch(): void {
  const splash = splashElement();
  if (!splash || splash.classList.contains('boot-splash-done')) return;
  document.getElementById(ESCAPE_ID)?.removeAttribute('hidden');
}

/** Fades the splash out and removes it from the DOM. */
export function dismissBootSplash(): void {
  window.clearTimeout(escapeTimer);
  const splash = splashElement();
  if (!splash) return;
  splash.classList.add('boot-splash-done');
  splash.addEventListener('transitionend', () => splash.remove(), { once: true });
  // Fallback removal in case the transition never fires (display: none tab, reduced motion).
  window.setTimeout(() => splash.remove(), 400);
}
