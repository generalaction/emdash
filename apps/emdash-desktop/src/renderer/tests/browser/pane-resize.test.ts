import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  disposeAllPtys,
  FrontendPty,
  getFrontendPty,
} from '@core/features/terminals/api/browser/pty/pty';
import { measureTerminalCell } from '@core/features/terminals/api/browser/pty/pty-dimensions';
import {
  PaneDimensionProvider,
  createPaneDimensionSink,
} from '@core/primitives/workbench-shell/browser/tabs/pane-dimension-provider';

describe('PaneDimensionProvider', () => {
  let host: HTMLDivElement;
  let root: Root;
  let style: HTMLStyleElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    style = document.createElement('style');
    style.textContent = '.h-full { height: 100% !important; }';
    document.head.append(style);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    style.remove();
    vi.restoreAllMocks();
  });

  it('seeds dimensions from the real provider and ignores a zero-size container', async () => {
    const sink = createPaneDimensionSink();
    host.style.cssText = 'width: 120px; height: 80px';
    await act(async () => {
      root.render(
        createElement(
          PaneDimensionProvider,
          Object.assign({ sink }, { children: createElement('span') })
        )
      );
    });
    await vi.waitFor(() => expect(sink.dimensions).toEqual({ width: 120, height: 80 }));

    const zeroHost = document.createElement('div');
    zeroHost.style.cssText = 'width: 0; height: 0';
    const zeroRoot = createRoot(zeroHost);
    const zeroSink = createPaneDimensionSink();
    const realResizeObserver = globalThis.ResizeObserver;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(_callback: ResizeObserverCallback) {}
        observe() {}
        disconnect() {}
        unobserve() {}
      }
    );
    await act(async () => {
      zeroRoot.render(
        createElement(
          PaneDimensionProvider,
          Object.assign({ sink: zeroSink }, { children: createElement('span') })
        )
      );
    });
    expect(zeroSink.dimensions).toBeNull();
    await act(async () => zeroRoot.unmount());
    zeroHost.remove();
    vi.stubGlobal('ResizeObserver', realResizeObserver);
  });

  it('seeds dimensions before a ResizeObserver callback can run', async () => {
    const realResizeObserver = globalThis.ResizeObserver;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(_callback: ResizeObserverCallback) {}
        observe() {}
        disconnect() {}
        unobserve() {}
      }
    );
    try {
      const sink = createPaneDimensionSink();
      host.style.cssText = 'width: 120px; height: 80px';
      await act(async () => {
        root.render(
          createElement(
            PaneDimensionProvider,
            Object.assign({ sink }, { children: createElement('span') })
          )
        );
      });
      expect(sink.dimensions).toEqual({ width: 120, height: 80 });
    } finally {
      vi.stubGlobal('ResizeObserver', realResizeObserver);
    }
  });
});

describe('measureTerminalCell', () => {
  it('cell height matches Math.floor(charHeight * lineHeight) for a fractional lineHeight', () => {
    // Use a lineHeight that produces a fractional product, so ceil and floor differ.
    const lineHeight = 1.2;
    const result = measureTerminalCell('monospace', 13, lineHeight, 0);
    expect(result).not.toBeNull();
    const { height } = result!;

    // Re-derive charHeight via canvas (same path as measureTerminalCell) so we
    // can compute the expected floor/ceil values independently.
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    ctx.font = '13px monospace';
    const mMetrics = ctx.measureText('M');
    const charHeight =
      typeof mMetrics.actualBoundingBoxAscent === 'number' &&
      typeof mMetrics.actualBoundingBoxDescent === 'number' &&
      mMetrics.actualBoundingBoxAscent + mMetrics.actualBoundingBoxDescent > 0
        ? mMetrics.actualBoundingBoxAscent + mMetrics.actualBoundingBoxDescent
        : 13;
    const expectedFloor = Math.floor(charHeight * lineHeight);
    const expectedCeil = Math.ceil(charHeight * lineHeight);

    // The function must return the floor value.
    expect(height).toBe(expectedFloor);
    // Verify our test is actually sensitive: floor and ceil differ for this input.
    // If they happen to be equal for this font/platform the test is vacuously true,
    // which is fine — but we log to confirm sensitivy was present.
    if (expectedFloor === expectedCeil) {
      console.warn(
        'measureTerminalCell ceil/floor test: charHeight * lineHeight was already an integer ' +
          `(charHeight=${charHeight}, lineHeight=${lineHeight}). Test is vacuously true on this platform.`
      );
    }
  });
});

describe('FrontendPty registry lifecycle', () => {
  const noopConnector = () => ({ connect: () => () => {} });

  beforeEach(() => {
    vi.stubGlobal('electronAPI', {
      eventOn: vi.fn(() => () => {}),
      eventSend: vi.fn(),
      invoke: vi.fn(() => Promise.resolve({ success: true, data: { buffer: '' } })),
    });
  });

  afterEach(() => {
    disposeAllPtys();
    document.querySelector('[data-terminal-host="true"]')?.remove();
    vi.unstubAllGlobals();
  });

  it('registers a FrontendPty in bySession on construction', () => {
    const pty = new FrontendPty('session-a', undefined, undefined, undefined, noopConnector());
    expect(FrontendPty.bySession.get('session-a')).toBe(pty);
    expect(getFrontendPty('session-a')).toBe(pty);
  });

  it('removes a FrontendPty from bySession on dispose', () => {
    const pty = new FrontendPty('session-b', undefined, undefined, undefined, noopConnector());
    expect(getFrontendPty('session-b')).toBe(pty);
    pty.dispose();
    expect(getFrontendPty('session-b')).toBeUndefined();
  });
});
