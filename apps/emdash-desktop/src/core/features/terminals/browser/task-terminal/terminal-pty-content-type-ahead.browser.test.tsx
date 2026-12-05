import { deferred } from '@emdash/shared/testing';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  PtySession,
  REFUSED_BURST_PAUSE_MS,
} from '@core/features/terminals/api/browser/pty/pty-session';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';
import type * as hostClientModule from '@core/primitives/desktop-host/browser/host-client';
import { TerminalPtyContent } from './terminal-pty-content';

// The real terminal view, PtyPane and xterm; only the settings and host clients and the search UI
// are stubbed. The "PTY" is the session connector: it records what it is sent.
vi.mock('@core/services/settings/api/client', () => ({
  getAppSettingsClient: async () => ({ get: async () => ({}) }),
}));
vi.mock('@core/primitives/desktop-host/browser/host-client', async (importOriginal) => ({
  ...(await importOriginal<typeof hostClientModule>()),
  getHostClient: async () => ({ events: { subscribe: async () => () => {} } }),
}));
vi.mock('@core/features/terminals/api/browser/pty/use-terminal-search', () => ({
  useTerminalSearch: () => ({
    isSearchOpen: false,
    searchQuery: '',
    searchStatus: null,
    searchInputRef: { current: null },
    openSearch: () => {},
    closeSearch: () => {},
    handleSearchQueryChange: () => {},
    stepSearch: () => {},
  }),
}));
vi.mock('@core/features/terminals/contributions/browser/pty/terminal-search-overlay', () => ({
  TerminalSearchOverlay: () => null,
}));

/** A session whose every attach waits until the test opens (or fails) it. */
function createSession() {
  const sent: string[] = [];
  const attaches: { open(): void; fail(): void }[] = [];
  const onInputRefused = vi.fn();
  let now = 10_000;
  let usable = true;
  /** Retained output the next attach replays, through the production log sink. */
  let replay: string | null = null;
  const session = new PtySession(
    'session-1',
    undefined,
    undefined,
    undefined,
    {
      connect: async (terminal) => {
        const gate = deferred<void>();
        attaches.push({ open: () => gate.resolve(), fail: () => gate.reject(new Error('x')) });
        await gate.promise;
        if (replay !== null)
          createXtermLogSink(terminal).reset({ baseOffset: 0, text: replay, truncated: false });
        return () => {};
      },
      sendInput: (data) => sent.push(data),
    },
    () => usable,
    { holdInputWhileConnecting: true, onInputRefused, now: () => now }
  );
  const nextAttach = async () => {
    await expect.poll(() => attaches.length, { timeout: 10_000 }).toBeGreaterThan(0);
    return attaches.shift()!;
  };
  return {
    session,
    sent,
    onInputRefused,
    nextAttach,
    replayOnAttach: (text: string) => (replay = text),
    advance: (ms: number) => {
      now += ms;
    },
    setUsable: (next: boolean) => {
      usable = next;
    },
  };
}

/** The app's Tailwind build is not loaded here; these are the layout utilities the pane relies on. */
const LAYOUT_CSS = `
  .flex { display: flex; } .flex-col { flex-direction: column; } .flex-1 { flex: 1 1 0%; }
  .h-full { height: 100%; } .w-full { width: 100%; } .min-h-0 { min-height: 0; }
  .relative { position: relative; } .absolute { position: absolute; }
`;

function textarea(): HTMLTextAreaElement | null {
  return document.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
}

/** Pastes through the browser's paste event, as a system paste into xterm's textarea would. */
function paste(text: string): void {
  const data = new DataTransfer();
  data.setData('text/plain', text);
  textarea()!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
}

/** Commits text through an input method, as xterm sees an IME composition. */
async function compose(text: string): Promise<void> {
  const input = textarea()!;
  input.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
  input.value += text;
  input.dispatchEvent(new CompositionEvent('compositionupdate', { data: text }));
  input.dispatchEvent(new CompositionEvent('compositionend', { data: text }));
  // xterm reads the committed text from the textarea on the next task.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('TerminalPtyContent type-ahead while its session is not ready (#3459)', () => {
  let host: HTMLDivElement;
  let style: HTMLStyleElement;
  let root: Root;
  let harness: ReturnType<typeof createSession>;

  beforeEach(() => {
    style = document.createElement('style');
    style.textContent = LAYOUT_CSS;
    document.head.append(style);
    host = document.createElement('div');
    Object.assign(host.style, {
      width: '800px',
      height: '400px',
      display: 'flex',
      flexDirection: 'column',
    });
    document.body.append(host);
    harness = createSession();
    root = createRoot(host);
    act(() => {
      root.render(
        <TerminalPtyContent
          activeSession={harness.session}
          allSessionIds={['session-1']}
          autoFocus
          emptyState={null}
          workspaceId="workspace-1"
        />
      );
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    harness.session.destroy();
    host.remove();
    style.remove();
  });

  async function focusedTerminal(): Promise<void> {
    await expect.poll(() => document.activeElement === textarea(), { timeout: 10_000 }).toBe(true);
  }

  it('sends keys, a paste and IME text typed while starting, once, in order', async () => {
    const attach = await harness.nextAttach();
    expect(harness.session.status).toBe('connecting');
    // The terminal is mounted and focused while the session starts.
    await focusedTerminal();

    await userEvent.keyboard('echo héllo{Tab}{ArrowUp}{Control>}c{/Control}{Enter}');
    paste('line1\nline2');
    await compose('日本');
    expect(harness.sent).toEqual([]);

    attach.open();
    await expect.poll(() => harness.sent.length, { timeout: 10_000 }).toBe(1);
    expect(harness.sent).toEqual(['echo héllo\t\x1b[A\x03\rline1\rline2日本']);
    expect(harness.session.status).toBe('ready');

    await userEvent.keyboard('x');
    await expect
      .poll(() => harness.sent, { timeout: 10_000 })
      .toEqual(['echo héllo\t\x1b[A\x03\rline1\rline2日本', 'x']);
  });

  it('discards what was typed when the session fails to start', async () => {
    const attach = await harness.nextAttach();
    await focusedTerminal();
    await userEvent.keyboard('hunter2{Enter}');
    attach.fail();
    await expect.poll(() => harness.session.status, { timeout: 10_000 }).toBe('disconnected');

    // Retrying gives a clean session: the old keys are never sent.
    const retry = harness.session.connect();
    (await harness.nextAttach()).open();
    await retry;
    expect(harness.sent).toEqual([]);
  });

  it('keeps the terminal mounted and focused during a re-attach and sends what was typed', async () => {
    (await harness.nextAttach()).open();
    await expect.poll(() => harness.session.status, { timeout: 10_000 }).toBe('ready');
    await focusedTerminal();
    const before = textarea();

    void harness.session.refreshAttachment();
    const attach = await harness.nextAttach();
    expect(harness.session.status).toBe('connecting');
    expect(textarea()).toBe(before);
    await userEvent.keyboard('git status{Enter}');
    expect(document.activeElement).toBe(before);

    attach.open();
    await expect.poll(() => harness.sent, { timeout: 10_000 }).toEqual(['git status\r']);
  });

  describe('never holds what the terminal generates itself', () => {
    async function ready(): Promise<void> {
      (await harness.nextAttach()).open();
      await expect.poll(() => harness.session.status, { timeout: 10_000 }).toBe('ready');
      await focusedTerminal();
    }

    it('drops replies to queries in output replayed while re-attaching', async () => {
      await ready();
      void harness.session.refreshAttachment();
      const attach = await harness.nextAttach();
      await userEvent.keyboard('echo hi');
      // Retained output with device-attribute, cursor-position and colour queries. Having typed,
      // xterm parses it synchronously, so its replies come while the session is not ready.
      harness.replayOnAttach('$ printf ...\r\n\x1b[c\x1b[>c\x1b[6n\x1b]11;?\x07$ ');
      attach.open();
      await expect.poll(() => harness.session.status, { timeout: 10_000 }).toBe('ready');
      expect(harness.sent).toEqual(['echo hi']);
    });

    it('drops focus reports while re-attaching', async () => {
      await ready();
      // The shell's last program turned focus reporting on.
      await new Promise<void>((resolve) =>
        harness.session.pty!.terminal.write('\x1b[?1004h', resolve)
      );
      // Turning it on in a focused terminal reports focus-in at once, while ready (as on main).
      harness.sent.length = 0;
      void harness.session.refreshAttachment();
      const attach = await harness.nextAttach();
      const outside = document.createElement('button');
      document.body.append(outside);
      outside.focus();
      textarea()!.focus();
      outside.remove();
      await userEvent.keyboard('ls{Enter}');
      attach.open();
      await expect.poll(() => harness.sent, { timeout: 10_000 }).toEqual(['ls\r']);
    });
  });

  describe('refused burst guard across read-only outage recovery (#3489)', () => {
    function renderContent(disabledReason: string | null): void {
      act(() => {
        root.render(
          <TerminalPtyContent
            activeSession={harness.session}
            allSessionIds={['session-1']}
            autoFocus
            disabledReason={disabledReason}
            emptyState={null}
            workspaceId="workspace-1"
          />
        );
      });
    }

    async function ready(): Promise<void> {
      (await harness.nextAttach()).open();
      await expect.poll(() => harness.session.status, { timeout: 10_000 }).toBe('ready');
      await focusedTerminal();
    }

    it('refuses tail keys and pastes typed straight across read-only recovery until the user pauses', async () => {
      await ready();

      // Outage: pane shows its read-only notice and refuses the prefix of the line.
      harness.setUsable(false);
      renderContent('Live actions are unavailable. Reconnecting to Orion.');
      textarea()!.focus();
      await userEvent.keyboard('rm -rf ');
      expect(harness.onInputRefused).toHaveBeenCalledOnce();
      expect(harness.onInputRefused).toHaveBeenCalledWith('unavailable');

      // Recovery: read-only notice clears while the user continues typing and pastes into the tail.
      harness.setUsable(true);
      renderContent(null);
      textarea()!.focus();
      harness.advance(60);
      await userEvent.keyboard('build/');
      harness.advance(60);
      paste('extra');
      harness.advance(60);
      await userEvent.keyboard('{Enter}');
      expect(harness.sent).toEqual([]);
      expect(harness.onInputRefused).toHaveBeenCalledOnce();

      // Pause past threshold: fresh typing is delivered immediately.
      harness.advance(REFUSED_BURST_PAUSE_MS);
      await userEvent.keyboard('ls{Enter}');
      await expect.poll(() => harness.sent.join(''), { timeout: 10_000 }).toBe('ls\r');
      expect(harness.onInputRefused).toHaveBeenCalledOnce();
    });

    it('lets Ctrl+C clear the guard immediately after recovery', async () => {
      await ready();

      harness.setUsable(false);
      renderContent('Live actions are unavailable. Reconnecting to Orion.');
      textarea()!.focus();
      await userEvent.keyboard('rm -rf ');
      expect(harness.sent).toEqual([]);

      harness.setUsable(true);
      renderContent(null);
      textarea()!.focus();
      harness.advance(60);
      await userEvent.keyboard('tail');
      expect(harness.sent).toEqual([]);

      harness.advance(60);
      await userEvent.keyboard('{Control>}c{/Control}');
      await expect.poll(() => harness.sent.join(''), { timeout: 10_000 }).toBe('\x03');

      await userEvent.keyboard('ok{Enter}');
      await expect.poll(() => harness.sent.join(''), { timeout: 10_000 }).toBe('\x03ok\r');
      expect(harness.onInputRefused).toHaveBeenCalledOnce();
    });

    it('delivers the first keystroke immediately after recovery when nothing was refused offline', async () => {
      await ready();

      harness.setUsable(false);
      renderContent('Live actions are unavailable. Reconnecting to Orion.');
      harness.setUsable(true);
      renderContent(null);
      textarea()!.focus();

      await userEvent.keyboard('pwd{Enter}');
      await expect.poll(() => harness.sent.join(''), { timeout: 10_000 }).toBe('pwd\r');
      expect(harness.onInputRefused).not.toHaveBeenCalled();
    });
  });
});
