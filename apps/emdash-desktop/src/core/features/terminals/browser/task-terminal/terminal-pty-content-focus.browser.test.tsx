import { reaction } from 'mobx';
import { act, forwardRef, useImperativeHandle, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PtySession } from '@core/features/terminals/api/browser/pty/pty-session';
import { TerminalPtyContent } from './terminal-pty-content';

// The real xterm pane is replaced by a focusable textarea; everything else is the real view.
vi.mock('@core/features/terminals/contributions/browser/pty/pty-pane', () => ({
  PtyPane: forwardRef<{ focus: () => void }, { sessionId: string }>(function PtyPane(
    { sessionId },
    ref
  ) {
    const input = useRef<HTMLTextAreaElement>(null);
    useImperativeHandle(ref, () => ({ focus: () => input.current?.focus() }));
    return <textarea ref={input} data-testid="terminal-input" data-session={sessionId} />;
  }),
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

// Report a measured pane so the terminal mounts without layout CSS.
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-dimension-provider', () => ({
  createPaneDimensionSink: () => ({ dimensions: { width: 800, height: 400 }, setDimensions() {} }),
  PaneDimensionProvider: ({ children }: { children: unknown }) => children,
  usePaneDimensions: () => ({ width: 800, height: 400 }),
}));

let attachFails = false;

/** A real session whose connector attaches (or fails) instantly, as after a Host reconnect. */
function createSession(): PtySession {
  return new PtySession('session-1', undefined, undefined, undefined, {
    connect: () => {
      if (attachFails) throw new Error('attach failed');
      return () => {};
    },
    sendInput: () => {},
  });
}

function terminalInput(): HTMLTextAreaElement | null {
  return document.querySelector('[data-testid="terminal-input"]');
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  }
}

describe('TerminalPtyContent focus across a session re-attach (#3452)', () => {
  let host: HTMLDivElement;
  let outside: HTMLButtonElement;
  let root: Root;
  let session: PtySession;

  beforeEach(async () => {
    host = document.createElement('div');
    host.style.height = '400px';
    host.style.display = 'flex';
    host.style.flexDirection = 'column';
    outside = document.createElement('button');
    outside.textContent = 'elsewhere';
    document.body.append(outside, host);
    attachFails = false;
    session = createSession();
    await session.connect();
    root = createRoot(host);
    await act(async () => {
      root.render(
        <TerminalPtyContent
          activeSession={session}
          allSessionIds={['session-1']}
          emptyState={null}
          workspaceId="workspace-1"
        />
      );
    });
    await settle();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    outside.remove();
  });

  /** The production re-attach after a Host generation change: ready -> connecting -> ready. */
  async function reattach(): Promise<void> {
    const before = terminalInput();
    const statuses: string[] = [];
    const stop = reaction(
      () => session.status,
      (status) => statuses.push(status)
    );
    await act(async () => {
      await session.refreshAttachment();
    });
    await settle();
    stop();
    // The session really re-attached, and its terminal stayed mounted throughout so keys typed
    // meanwhile are held (#3459).
    expect(statuses).toEqual(['connecting', 'ready']);
    expect(terminalInput()).toBe(before);
  }

  /** An attach that fails, then a retry that succeeds: the terminal is unmounted in between. */
  async function reattachAfterFailure(): Promise<void> {
    const before = terminalInput();
    attachFails = true;
    await act(async () => {
      await expect(session.refreshAttachment()).rejects.toThrow('attach failed');
    });
    await settle();
    expect(session.status).toBe('disconnected');
    expect(terminalInput()).toBeNull();

    attachFails = false;
    await act(async () => {
      await session.connect();
    });
    await settle();
    expect(session.status).toBe('ready');
    expect(terminalInput()).not.toBe(before);
  }

  it('returns focus to the terminal after it is remounted', async () => {
    expect(session.status).toBe('ready');
    terminalInput()?.focus();
    expect(document.activeElement).toBe(terminalInput());

    await reattachAfterFailure();

    expect(terminalInput()).not.toBeNull();
    expect(document.activeElement).toBe(terminalInput());
  });

  it('does not take focus when the terminal did not have it', async () => {
    outside.focus();

    await reattach();

    expect(document.activeElement).toBe(outside);
  });
});
