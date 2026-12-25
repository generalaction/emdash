import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { FrontendPty } from '@core/features/terminals/api/browser/pty/pty';
import { createWorkspaceTerminalAttachments } from '@core/features/terminals/api/browser/terminal-attachments';
import { PtyPane } from '@core/features/terminals/contributions/browser/pty/pty-pane';
import type * as hostClientModule from '@core/primitives/desktop-host/browser/host-client';

// Kill-line is a macOS shortcut, and the platform is read when the modules load.
const restorePlatform = vi.hoisted(() => {
  Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
  return () => Reflect.deleteProperty(navigator, 'platform');
});

vi.mock('@core/services/settings/api/client', () => ({
  getAppSettingsClient: async () => ({ get: async () => ({}) }),
}));
vi.mock('@core/primitives/desktop-host/browser/host-client', async (importOriginal) => ({
  ...(await importOriginal<typeof hostClientModule>()),
  getHostClient: async () => ({ events: { subscribe: async () => () => {} } }),
}));

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let pty: FrontendPty | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  pty?.dispose();
  root = null;
  container = null;
  pty = null;
});
afterAll(() => restorePlatform());

describe('shortcuts the terminal handles', () => {
  it('sends Shift+Enter and kill-line once and passes neither event on', async () => {
    const sent: string[] = [];
    pty = new FrontendPty('shortcuts', undefined, undefined, undefined, {
      connect: () => () => {},
      sendInput: (data) => sent.push(data),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root!.render(
        <div style={{ width: 800, height: 400 }}>
          <PtyPane
            attachments={createWorkspaceTerminalAttachments('workspace-1')}
            mapShiftEnterToCtrlJ
            pty={pty!}
            sessionId={pty!.sessionId}
            workspaceId="workspace-1"
          />
        </div>
      )
    );
    // xterm draws in the next frames, and must finish before the test disposes it.
    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const input = container.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!;
    const passedOn = vi.fn();
    // Added after xterm's own capturing listener on the same element.
    input.addEventListener('keydown', passedOn, true);
    container.addEventListener('keydown', passedOn);
    const press = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      input.dispatchEvent(event);
      return event;
    };

    const events = [
      press({ key: 'Enter', shiftKey: true }),
      press({ key: 'Backspace', metaKey: true }),
    ];
    expect(sent).toEqual(['\x0a', '\x15']);
    expect(events.map((event) => event.defaultPrevented)).toEqual([true, true]);
    expect(passedOn).not.toHaveBeenCalled();

    // A key the terminal does not handle itself still gets through.
    press({ key: 'Shift', shiftKey: true });
    expect(passedOn).toHaveBeenCalled();
  });
});
