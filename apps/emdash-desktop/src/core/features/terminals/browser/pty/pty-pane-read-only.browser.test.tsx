import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { FrontendPty } from '@core/features/terminals/api/browser/pty/pty';
import { createWorkspaceTerminalAttachments } from '@core/features/terminals/api/browser/terminal-attachments';
import { PaneSizingContextProvider } from '@core/features/terminals/contributions/browser/pty/pane-sizing-context';
import { PtyPane } from '@core/features/terminals/contributions/browser/pty/pty-pane';
import type * as hostClientModule from '@core/primitives/desktop-host/browser/host-client';
import {
  createPaneDimensionSink,
  PaneDimensionProvider,
} from '@core/primitives/workbench-shell/browser/tabs/pane-dimension-provider';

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

describe('PtyPane while read-only (#3452)', () => {
  // During a Host outage the pane is read-only: xterm discards keys before they reach the
  // session, so they never pass the session's send gate. They must still count as lost input.
  it('reports keys typed into a read-only pane as dropped, and sends nothing', async () => {
    const sendInput = vi.fn();
    const dropped: string[] = [];
    pty = new FrontendPty('read-only-pane', undefined, undefined, undefined, {
      connect: () => () => {},
      sendInput,
      dropped: (data) => dropped.push(data),
    });
    const sinks = [createPaneDimensionSink(), createPaneDimensionSink()];
    const render = (readOnly: boolean, mounted = [0], originalReadOnly = readOnly) =>
      act(() =>
        root!.render(
          <div style={{ width: 800, height: 400 }}>
            {mounted.map((index) => (
              <PaneDimensionProvider key={index} sink={sinks[index]!}>
                <PaneSizingContextProvider sessionIds={[pty!.sessionId]}>
                  <PtyPane
                    attachments={createWorkspaceTerminalAttachments('workspace-1')}
                    pty={pty!}
                    readOnly={index === 0 ? originalReadOnly : readOnly}
                    sessionId={pty!.sessionId}
                    workspaceId="workspace-1"
                  />
                </PaneSizingContextProvider>
              </PaneDimensionProvider>
            ))}
          </div>
        )
      );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    render(true);
    const textarea = await expect
      .poll(() => container!.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea'), {
        timeout: 10_000,
      })
      .toBeTruthy()
      .then(() => container!.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!);
    textarea.focus();

    await userEvent.keyboard('abc{Enter}');
    await expect.poll(() => dropped.join(''), { timeout: 10_000 }).toBe('abc\r');
    expect(sendInput).not.toHaveBeenCalled();

    await new Promise<void>((resolve) => pty!.terminal.write('\x1b[?1004$p', resolve));
    expect(dropped.join('')).toBe('abc\r');
    expect(sendInput).not.toHaveBeenCalled();

    // Native/browser paste into a read-only pane is counted together with discarded keys.
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: new DataTransfer(),
    });
    pasteEvent.clipboardData?.setData('text/plain', 'pasted-text');
    textarea.dispatchEvent(pasteEvent);
    await expect.poll(() => dropped.join(''), { timeout: 10_000 }).toBe('abc\rpasted-text');
    expect(sendInput).not.toHaveBeenCalled();

    // Writable again: keys are sent and no longer counted as dropped.
    render(false);
    textarea.focus();
    await userEvent.keyboard('d');
    await expect.poll(() => sendInput.mock.calls.flat().join(''), { timeout: 10_000 }).toBe('d');
    textarea.dispatchEvent(pasteEvent);
    await expect
      .poll(() => sendInput.mock.calls.flat().join(''), { timeout: 10_000 })
      .toBe('dpasted-text');
    expect(dropped.join('')).toBe('abc\rpasted-text');

    // The previous view can remain mounted while a new view takes ownership of the same xterm.
    const previousHost = pty.ownedContainer.parentElement;
    render(true, [0, 1]);
    expect(pty.ownedContainer.parentElement).not.toBe(previousHost);
    textarea.dispatchEvent(pasteEvent);
    textarea.focus();
    await userEvent.keyboard('e');
    expect(dropped.join('')).toBe('abc\rpasted-textpasted-texte');
    render(true, [0, 1], false);
    expect(pty.terminal.options.disableStdin).toBe(true);
    render(false, [0, 1], true);
    textarea.dispatchEvent(pasteEvent);
    expect(sendInput.mock.calls.flat().join('')).toBe('dpasted-textpasted-text');
    expect(dropped.join('')).toBe('abc\rpasted-textpasted-texte');

    render(true, [0, 1], false);
    render(true, [1]);
    expect(pty.terminal.options.disableStdin).toBe(true);
  });

  it.skipIf(/Mac|iPod|iPhone|iPad/.test(navigator.platform))('counts shortcut pastes', async () => {
    // User-provided text can match the shape of a terminal-generated reply.
    const clipboardText = '\x1b[?1;2c';
    const readTextSpy = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue(clipboardText);
    const sendInput = vi.fn();
    const dropped: string[] = [];
    pty = new FrontendPty('read-only-paste-shortcut', undefined, undefined, undefined, {
      connect: () => () => {},
      sendInput,
      dropped: (data) => dropped.push(data),
    });
    const sink = createPaneDimensionSink();
    const render = (readOnly: boolean) =>
      act(() =>
        root!.render(
          <div style={{ width: 800, height: 400 }}>
            <PaneDimensionProvider sink={sink}>
              <PaneSizingContextProvider sessionIds={[pty!.sessionId]}>
                <PtyPane
                  attachments={createWorkspaceTerminalAttachments('workspace-1')}
                  pty={pty!}
                  readOnly={readOnly}
                  sessionId={pty!.sessionId}
                  workspaceId="workspace-1"
                />
              </PaneSizingContextProvider>
            </PaneDimensionProvider>
          </div>
        )
      );
    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      render(true);
      const textarea = await expect
        .poll(() => container!.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea'), {
          timeout: 10_000,
        })
        .toBeTruthy()
        .then(() => container!.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!);
      textarea.focus();

      await userEvent.keyboard('{Control>}{Shift>}v{/Shift}{/Control}');
      await expect.poll(() => dropped, { timeout: 10_000 }).toEqual([clipboardText]);
      expect(sendInput).not.toHaveBeenCalled();

      render(false);
      textarea.focus();
      await userEvent.keyboard('{Control>}{Shift>}v{/Shift}{/Control}');
      await expect
        .poll(() => sendInput.mock.calls.flat(), { timeout: 10_000 })
        .toEqual([clipboardText]);
      expect(dropped).toEqual([clipboardText]);
    } finally {
      readTextSpy.mockRestore();
    }
  });
});
