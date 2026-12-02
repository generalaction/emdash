import { decodeResourceUri, formatAbsolute } from '@emdash/core/primitives/path/api';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  HTML_PREVIEW_DEBOUNCE_MS,
  HtmlContentRenderer,
  MAX_HTML_PREVIEW_RESOURCE_BYTES,
} from './html-renderer';

const { realPath, readText, readImageFile } = vi.hoisted(() => ({
  realPath: vi.fn(),
  readText: vi.fn(),
  readImageFile: vi.fn(),
}));

vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => ({ fs: { realPath, readText } }),
}));

vi.mock('@core/features/files/api/browser/file-content', () => ({ readImageFile }));

vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({ path: '/workspace', sshConnectionId: 'test-host' }),
}));

vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({ pane: { open: vi.fn() } }),
}));

function nativePathFromUri(uri: string): string {
  const decoded = decodeResourceUri(uri as never);
  if (!decoded.success) throw new Error(decoded.error.message);
  return formatAbsolute(decoded.data.path);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  realPath.mockImplementation(async ({ uri }: { uri: string }) => {
    const decoded = decodeResourceUri(uri as never);
    if (!decoded.success) return { success: false };
    return { success: true, data: { path: decoded.data.path } };
  });
});

afterEach(() => {
  vi.useRealTimers();
});

it('runs scripts up to 2 MiB, warns only for oversized resources in DOM order, and blocks fallback', async () => {
  const source = `/*${'x'.repeat(300 * 1024)}*/\nwindow.largeScriptLoaded = true;`;
  const firstOversizedGate = deferred<void>();
  let secondOversizedDone = false;

  readText.mockImplementation(async ({ uri }: { uri: string }) => {
    const raw = nativePathFromUri(uri);
    if (raw.endsWith('missing.css')) throw new Error('Read failed');
    if (raw.endsWith('vendor.js')) {
      return {
        success: true,
        data: { content: source, truncated: false, totalSize: source.length },
      };
    }
    if (raw.endsWith('first-oversized.css')) {
      await firstOversizedGate.promise;
      return {
        success: true,
        data: { content: '', truncated: true, totalSize: MAX_HTML_PREVIEW_RESOURCE_BYTES + 1 },
      };
    }
    secondOversizedDone = true;
    firstOversizedGate.resolve();
    return {
      success: true,
      data: { content: '', truncated: true, totalSize: MAX_HTML_PREVIEW_RESOURCE_BYTES + 2 },
    };
  });
  readImageFile.mockRejectedValue(new Error('Image read failed'));

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const messages: unknown[] = [];
  const onMessage = (event: MessageEvent) => {
    if (event.source === host.querySelector('iframe')?.contentWindow) messages.push(event.data);
  };
  window.addEventListener('message', onMessage);

  try {
    await act(async () => {
      root.render(
        <HtmlContentRenderer
          filePath="/workspace/index.html"
          rawContent={`<!doctype html>
            <link rel="stylesheet" href="missing.css">
            <link rel="stylesheet" href="first-oversized.css">
            <img src="missing.png" alt="">
            <script src="vendor.js"></script>
            <script src="second-oversized.js">window.fallbackRan = true;</script>
            <script>
              parent.postMessage({loaded: window.largeScriptLoaded, fallback: Boolean(window.fallbackRan)}, '*');
            </script>`}
        />
      );
    });

    await expect.element(page.getByRole('note')).toHaveTextContent('first-oversized.css');
    expect(secondOversizedDone).toBe(true);
    const items = Array.from(host.querySelectorAll('[role="note"] li')).map(
      (el) => el.textContent ?? ''
    );
    expect(items).toEqual([
      expect.stringContaining('Skipped “first-oversized.css” because it exceeds the 2 MiB limit'),
      expect.stringContaining('Skipped “second-oversized.js” because it exceeds the 2 MiB limit'),
    ]);
    expect(items[0]).toContain('Updates on the next HTML change.');
    await expect.poll(() => messages).toContainEqual({ loaded: true, fallback: false });
    expect(readText).toHaveBeenCalledWith(
      {
        uri: expect.stringContaining('vendor.js'),
        options: { maxBytes: MAX_HTML_PREVIEW_RESOURCE_BYTES },
      },
      { signal: expect.any(AbortSignal) }
    );
  } finally {
    window.removeEventListener('message', onMessage);
    await act(async () => root.unmount());
    host.remove();
  }
});

it('debounces rapid HTML edits and aborts superseded reads on edit and unmount', async () => {
  vi.useFakeTimers();
  const signals: AbortSignal[] = [];
  const pendingReads: Array<
    ReturnType<
      typeof deferred<{
        success: true;
        data: { content: string; truncated: boolean; totalSize: number };
      }>
    >
  > = [];

  readText.mockImplementation((_input: unknown, opts?: { signal?: AbortSignal }) => {
    if (opts?.signal) signals.push(opts.signal);
    const gate = deferred<{
      success: true;
      data: { content: string; truncated: boolean; totalSize: number };
    }>();
    pendingReads.push(gate);
    return gate.promise;
  });

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(
        <HtmlContentRenderer
          filePath="/workspace/index.html"
          rawContent={`<!doctype html><script src="app.js"></script><p>v1</p>`}
        />
      );
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    // Rapid edits abort the in-flight v1 read and debounce v2/v3 into a single read.
    await act(async () => {
      root.render(
        <HtmlContentRenderer
          filePath="/workspace/index.html"
          rawContent={`<!doctype html><script src="app.js"></script><p>v2</p>`}
        />
      );
      root.render(
        <HtmlContentRenderer
          filePath="/workspace/index.html"
          rawContent={`<!doctype html><script src="app.js"></script><p>v3</p>`}
        />
      );
    });
    expect(signals[0]?.aborted).toBe(true);
    expect(signals).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(HTML_PREVIEW_DEBOUNCE_MS);
    });
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);

    // Unmounting aborts the in-flight v3 read.
    await act(async () => {
      root.unmount();
    });
    expect(signals[1]?.aborted).toBe(true);
  } finally {
    for (const gate of pendingReads) {
      gate.resolve({ success: true, data: { content: '', truncated: false, totalSize: 0 } });
    }
    host.remove();
  }
});

it('encodes duplicate resources once per render and caps total inlined bytes at 8 MiB', async () => {
  const btoaSpy = vi.spyOn(window, 'btoa');
  readText.mockImplementation(async ({ uri }: { uri: string }) => {
    const raw = nativePathFromUri(uri);
    return {
      success: true,
      data: {
        content: `/* ${raw} */`,
        truncated: false,
        totalSize: MAX_HTML_PREVIEW_RESOURCE_BYTES,
      },
    };
  });

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(
        <HtmlContentRenderer
          filePath="/workspace/index.html"
          rawContent={`<!doctype html>
            <script src="a.js"></script>
            <script src="a.js"></script>
            <script src="b.js"></script>
            <script src="c.js"></script>
            <script src="d.js"></script>
            <script src="e.js"></script>
            <script src="f.js"></script>`}
        />
      );
    });

    await expect.element(page.getByRole('note')).toHaveTextContent('Skipped “e.js”');
    const items = Array.from(host.querySelectorAll('[role="note"] li')).map(
      (el) => el.textContent ?? ''
    );
    expect(items).toEqual([
      expect.stringContaining('Skipped “e.js” because the preview exceeded the 8 MiB total'),
      expect.stringContaining('Skipped “f.js” because the preview exceeded the 8 MiB total'),
    ]);
    // 4 unique 2 MiB scripts fit the 8 MiB budget; a.js is only read and encoded once,
    // and e.js/f.js are never read once the budget is reached.
    expect(readText).toHaveBeenCalledTimes(4);
    expect(btoaSpy).toHaveBeenCalledTimes(4);
  } finally {
    btoaSpy.mockRestore();
    await act(async () => root.unmount());
    host.remove();
  }
});

it('latches the 8 MiB budget on non-dividing sizes and skips trailing small scripts', async () => {
  const mib19 = Math.floor(1.9 * 1024 * 1024);
  const mib1 = 1024 * 1024;
  const kib10 = 10 * 1024;
  const readPaths: string[] = [];

  readText.mockImplementation(async ({ uri }: { uri: string }) => {
    const raw = nativePathFromUri(uri);
    readPaths.push(raw);
    if (raw.endsWith('vendor.js')) {
      return {
        success: true,
        data: { content: 'window.vendor = true;', truncated: false, totalSize: mib1 },
      };
    }
    if (raw.endsWith('app.js') || raw.endsWith('later.js')) {
      return {
        success: true,
        data: { content: 'window.trailingRan = true;', truncated: false, totalSize: kib10 },
      };
    }
    return { success: true, data: { content: '/* chunk */', truncated: false, totalSize: mib19 } };
  });

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const messages: unknown[] = [];
  const onMessage = (event: MessageEvent) => {
    if (event.source === host.querySelector('iframe')?.contentWindow) messages.push(event.data);
  };
  window.addEventListener('message', onMessage);

  try {
    await act(async () => {
      root.render(
        <HtmlContentRenderer
          filePath="/workspace/index.html"
          rawContent={`<!doctype html>
            <script src="c1.js"></script>
            <script src="c2.js"></script>
            <script src="c3.js"></script>
            <script src="c4.js"></script>
            <script src="vendor.js"></script>
            <script src="app.js"></script>
            <script src="s7.js"></script>
            <script src="s8.js"></script>
            <script src="later.js"></script>
            <script>
              parent.postMessage({ trailingRan: Boolean(window.trailingRan) }, '*');
            </script>`}
        />
      );
    });

    await expect.element(page.getByRole('note')).toHaveTextContent('Skipped “vendor.js”');
    const items = Array.from(host.querySelectorAll('[role="note"] li')).map(
      (el) => el.textContent ?? ''
    );
    expect(items).toEqual([
      expect.stringContaining('Skipped “vendor.js” because the preview exceeded the 8 MiB total'),
      expect.stringContaining('Skipped “app.js” because the preview exceeded the 8 MiB total'),
      expect.stringContaining('Skipped “s7.js” because the preview exceeded the 8 MiB total'),
      expect.stringContaining('Skipped “s8.js” because the preview exceeded the 8 MiB total'),
      expect.stringContaining('Skipped “later.js” because the preview exceeded the 8 MiB total'),
    ]);
    await expect.poll(() => messages).toContainEqual({ trailingRan: false });
    // Batch 3 (later.js) is never read once batch 2 latches the budget.
    expect(readPaths).not.toContain('/workspace/later.js');
  } finally {
    window.removeEventListener('message', onMessage);
    await act(async () => root.unmount());
    host.remove();
  }
});

it('warns when inline or external module scripts use relative imports or import.meta.url', async () => {
  readText.mockImplementation(async ({ uri }: { uri: string }) => {
    const raw = nativePathFromUri(uri);
    if (raw.endsWith('meta.js')) {
      const content = `export const loc = import.meta.url;`;
      return { success: true, data: { content, truncated: false, totalSize: content.length } };
    }
    if (raw.endsWith('standalone.js')) {
      const content = `export const ok = 42;`;
      return { success: true, data: { content, truncated: false, totalSize: content.length } };
    }
    throw new Error(`ENOENT: ${raw}`);
  });

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);

  try {
    // Inline module script with a relative import shows the warning once.
    await act(async () => {
      root.render(
        <HtmlContentRenderer
          filePath="/workspace/index.html"
          rawContent={`<!doctype html>
            <script type="module">import { x } from './other.js'; console.log(x);</script>
            <script type="module">await import('./lazy.js');</script>`}
        />
      );
    });
    await expect
      .element(page.getByRole('note'))
      .toHaveTextContent(
        'Module scripts with relative imports or import.meta.url are not supported'
      );
    expect(host.querySelectorAll('[role="note"] li')).toHaveLength(1);

    const readPaths = () =>
      readText.mock.calls.map(([arg]) => nativePathFromUri((arg as { uri: string }).uri));

    // A self-contained external module script clears the warning, so the next
    // case starts from a state with no banner.
    await act(async () => {
      root.render(
        <HtmlContentRenderer
          filePath="/workspace/index.html"
          rawContent={`<!doctype html><script type="module" src="./standalone.js"></script>`}
        />
      );
    });
    await expect.poll(() => host.querySelector('[role="note"]')).toBeNull();
    expect(readPaths().some((path) => path.endsWith('standalone.js'))).toBe(true);

    // An external module script using import.meta.url brings the warning back.
    await act(async () => {
      root.render(
        <HtmlContentRenderer
          filePath="/workspace/index.html"
          rawContent={`<!doctype html><script type="module" src="./meta.js"></script>`}
        />
      );
    });
    await expect
      .element(page.getByRole('note'))
      .toHaveTextContent(
        'Module scripts with relative imports or import.meta.url are not supported'
      );
    expect(readPaths().some((path) => path.endsWith('meta.js'))).toBe(true);
    expect(host.querySelectorAll('[role="note"] li')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
