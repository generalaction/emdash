import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Law: for every URL a page in the main window tries to open (window.open / target=_blank) or
// navigate to, and for every main-window state (open, destroyed, absent), no new Electron window
// is ever allowed. External http(s) and mailto URLs are handed on exactly once to the
// renderer fallback while the main window is alive, otherwise straight to the system browser.
// Every other URL reaches neither the prompt nor the system browser.
//
// Guards:
// - a3a4e70d9b (#2515): with no live main window the request was only emitted to a renderer
//   that was not there, so the link silently did nothing.
//
// Run count and seed come from tooling/vitest/setup-fast-check.mjs.

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(async (_url: string) => {}),
  emit: vi.fn(),
  mainWindow: null as { isDestroyed(): boolean } | null,
}));

vi.mock('electron', () => ({ shell: { openExternal: mocks.openExternal } }));
vi.mock('@core/features/workbench/node/event-host', () => ({
  desktopHostEvents: { emit: mocks.emit },
}));
vi.mock('@main/host/window', () => ({ getMainWindow: () => mocks.mainWindow }));
vi.mock('@main/lib/logger', () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const { registerExternalLinkHandlers } = await import('./externalLinks');

type WindowOpenHandler = (details: { url: string }) => { action: 'allow' | 'deny' };
type NavigateHandler = (event: { preventDefault(): void }, url: string) => void;

function registerOnFakeWindow(rendererUrl: string) {
  let windowOpen: WindowOpenHandler | undefined;
  let navigate: NavigateHandler | undefined;
  const win = {
    webContents: {
      setWindowOpenHandler: (handler: WindowOpenHandler) => {
        windowOpen = handler;
      },
      on: (event: string, handler: NavigateHandler) => {
        if (event === 'will-navigate') navigate = handler;
      },
    },
  };
  registerExternalLinkHandlers(win as never, rendererUrl);
  return { windowOpen: windowOpen!, navigate: navigate! };
}

const rendererUrl = fc.constantFrom('app://emdash/index.html', 'http://localhost:5173/');
const url = fc
  .record({
    scheme: fc.constantFrom('http', 'https', 'HTTPS', 'file', 'javascript', 'mailto', 'app', 'x'),
    separator: fc.constantFrom('://', ':', ':/'),
    host: fc.constantFrom('example.com', 'localhost:5173', 'LOCALHOST:5173', 'emdash', 'a.b:8080'),
    rest: fc.constantFrom('', '/', '/path?q=1#h', '/../x'),
  })
  .map(({ scheme, separator, host, rest }) => `${scheme}${separator}${host}${rest}`);
const windowState = fc.constantFrom('alive', 'destroyed', 'absent');
const channel = fc.constantFrom('window-open', 'will-navigate');

function sameOrigin(a: string, b: string): boolean {
  if (!URL.canParse(a) || !URL.canParse(b)) return false;
  const left = new URL(a);
  const right = new URL(b);
  return left.protocol === right.protocol && left.host.toLowerCase() === right.host.toLowerCase();
}

describe('external link handlers', () => {
  beforeEach(() => {
    mocks.openExternal.mockClear();
    mocks.emit.mockClear();
  });

  it('hands every external http(s) link on exactly once and nothing else', () => {
    fc.assert(
      fc.property(rendererUrl, url, windowState, channel, (renderer, target, state, via) => {
        mocks.openExternal.mockClear();
        mocks.emit.mockClear();
        mocks.mainWindow = state === 'absent' ? null : { isDestroyed: () => state === 'destroyed' };
        const handlers = registerOnFakeWindow(renderer);
        const external = /^(?:https?:\/\/|mailto:)/i.test(target) && !sameOrigin(target, renderer);
        const fileNavigation = /^file:/i.test(target);

        if (via === 'window-open') {
          expect(handlers.windowOpen({ url: target })).toEqual({
            action: 'deny',
          });
        } else {
          const preventDefault = vi.fn();
          handlers.navigate({ preventDefault }, target);
          expect(preventDefault).toHaveBeenCalledTimes(external || fileNavigation ? 1 : 0);
        }

        const prompted = mocks.emit.mock.calls.map(([, event]) => (event as { url: string }).url);
        const opened = mocks.openExternal.mock.calls.map(([opened]) => opened);
        if (!external) {
          expect({ prompted, opened }).toEqual({ prompted: [], opened: [] });
        } else if (state === 'alive') {
          expect({ prompted, opened }).toEqual({ prompted: [target], opened: [] });
        } else {
          expect({ prompted, opened }).toEqual({ prompted: [], opened: [target] });
        }
      })
    );
  });
});
