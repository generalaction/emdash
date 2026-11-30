import { Alert } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';
import { HTML_EXTS } from '@core/features/editor/api/browser/renderers/fileKind';
import { resolveWorkspaceResourcePath } from '@core/features/editor/api/browser/renderers/workspace-resource-path';
import {
  createWorkspaceResourceReader,
  type WorkspaceTextResource,
} from '@core/features/editor/api/browser/renderers/workspace-resource-read';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { useWorkspace } from '@core/features/workbench/api/browser/task-composition-context';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import { pointAtPreviewSource } from './preview-source-url';

interface HtmlRendererProps {
  tab: FileTabResource;
}

interface HtmlContentRendererProps {
  filePath: string;
  rawContent: string;
}

type ProcessedPreview = {
  html: string;
  warnings: string[];
};

const LINK_INTERCEPT_MESSAGE_TYPE = 'emdash-html-link';
export const MAX_HTML_PREVIEW_RESOURCE_BYTES = 2 * 1024 * 1024;
export const HTML_PREVIEW_DEBOUNCE_MS = 150;

const LINK_INTERCEPT_SCRIPT = `
(function(){
  document.addEventListener('click', function(e){
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    var href = a.getAttribute('href');
    if (!href) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#')) return;
    e.preventDefault();
    try { parent.postMessage({ type: ${JSON.stringify(LINK_INTERCEPT_MESSAGE_TYPE)}, href: href }, '*'); } catch(_){}
  }, true);
  // Also block form submits which would otherwise navigate the iframe.
  document.addEventListener('submit', function(e){ e.preventDefault(); }, true);
})();
`;

function previewResourceWarning(path: string, totalSize: number): string {
  const limit = MAX_HTML_PREVIEW_RESOURCE_BYTES / (1024 * 1024);
  return `Skipped “${path}” because it exceeds the ${limit} MiB limit (${totalSize.toLocaleString()} bytes). Updates on the next HTML change.`;
}

/**
 * Renders an HTML file in a sandboxed iframe preview.
 * The source/preview toggle lives in the FileContent container above this component.
 */
export const HtmlRenderer = observer(function HtmlRenderer({ tab }: HtmlRendererProps) {
  // Touch bufferVersion so this observer re-renders when the buffer is first
  // populated — otherwise the preview can stick on stale content.
  void tab.bufferVersion;
  const rawContent = tab.bufferText();

  return <HtmlContentRenderer filePath={tab.path} rawContent={rawContent} />;
});

export const HtmlContentRenderer = observer(function HtmlContentRenderer({
  filePath,
  rawContent,
}: HtmlContentRendererProps) {
  const workspace = useWorkspace();
  const workspacePath = workspace.path;
  const { pane } = usePaneContext();
  const fileName = filePath.split('/').pop() ?? filePath;

  const [preview, setPreview] = useState<ProcessedPreview | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const lastRunRef = useRef<{
    filePath: string;
    workspacePath: string;
    sshConnectionId: string | undefined;
  } | null>(null);

  // Keep the previous processed HTML visible while reprocessing so the iframe
  // doesn't flash to "Loading…" on every keystroke. Debounce repeated edits to
  // the same file and cancel superseded reads on change and unmount.
  useEffect(() => {
    if (!rawContent) {
      setPreview(null);
      setIsProcessing(false);
      lastRunRef.current = null;
      return;
    }

    const previous = lastRunRef.current;
    const shouldDebounce =
      previous !== null &&
      previous.filePath === filePath &&
      previous.workspacePath === workspacePath &&
      previous.sshConnectionId === workspace.sshConnectionId;

    lastRunRef.current = {
      filePath,
      workspacePath,
      sshConnectionId: workspace.sshConnectionId,
    };

    const controller = new AbortController();
    const run = () => {
      if (controller.signal.aborted) return;
      setIsProcessing(true);
      void buildHtmlPreview(
        rawContent,
        filePath,
        workspacePath,
        workspace.sshConnectionId,
        controller.signal
      )
        .then((nextPreview) => {
          if (!controller.signal.aborted) setPreview(nextPreview);
        })
        .catch(() => {
          if (!controller.signal.aborted) setPreview({ html: rawContent, warnings: [] });
        })
        .finally(() => {
          if (!controller.signal.aborted) setIsProcessing(false);
        });
    };

    const timer = shouldDebounce ? window.setTimeout(run, HTML_PREVIEW_DEBOUNCE_MS) : undefined;
    if (!shouldDebounce) run();

    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      controller.abort();
    };
  }, [rawContent, filePath, workspace.sshConnectionId, workspacePath]);

  // Route link clicks postMessaged from the sandbox into the tab manager so
  // sibling HTML files open as new tabs.
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      if (e.source !== iframeRef.current?.contentWindow) return;
      const data = e.data as { type?: string; href?: string } | null;
      if (!data || data.type !== LINK_INTERCEPT_MESSAGE_TYPE || typeof data.href !== 'string')
        return;
      const target = resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: filePath,
        resourcePath: data.href,
      });
      if (!target) return;
      const ext = target.split('.').pop()?.toLowerCase() ?? '';
      if (HTML_EXTS.has(ext)) {
        pane.open('file', { path: target, preview: false });
      }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [filePath, workspacePath, pane]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-(--em-surface)">
      {preview && preview.warnings.length > 0 && (
        <Alert.Root
          status="warning"
          className="max-h-[40%] shrink-0 overflow-auto rounded-none border-x-0 border-t-0 py-2.5 pr-4"
        >
          <ul className="space-y-1 text-xs leading-relaxed wrap-anywhere">
            {preview.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </Alert.Root>
      )}
      {preview !== null ? (
        <iframe
          ref={iframeRef}
          title={fileName}
          srcDoc={preview.html}
          // allow-scripts: lets the link-intercept script and the page's own JS run.
          // No allow-same-origin: keeps the iframe an opaque origin so it can't read
          // host cookies / localStorage. Resources are inlined, so no network needed.
          sandbox="allow-scripts"
          className="min-h-0 w-full flex-1 border-0 bg-white"
        />
      ) : (
        <div className="flex h-full items-center justify-center text-xs text-foreground-passive">
          {isProcessing ? 'Loading preview…' : 'Empty file'}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// HTML processing
// ---------------------------------------------------------------------------

/**
 * Parses the raw HTML, replaces supported relative resources (CSS link,
 * script src, img src, and source src) with data: URLs of content fetched from the
 * workspace, and appends a script that intercepts in-page anchor clicks via
 * postMessage. Resources referenced multiple times (e.g. the same image used
 * in several places) are fetched only once per call.
 */
export async function processHtmlForPreview(
  rawHtml: string,
  containingFilePath: string,
  workspacePath: string,
  sshConnectionId: string | undefined
): Promise<string> {
  const { html } = await buildHtmlPreview(
    rawHtml,
    containingFilePath,
    workspacePath,
    sshConnectionId
  );
  return html;
}

type WarningEntry = {
  resolvedPath: string;
  message: string;
};

async function buildHtmlPreview(
  rawHtml: string,
  containingFilePath: string,
  workspacePath: string,
  sshConnectionId: string | undefined,
  signal?: AbortSignal
): Promise<ProcessedPreview> {
  const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
  if (!doc.documentElement) return { html: rawHtml, warnings: [] };

  const reader = createWorkspaceResourceReader(workspacePath, sshConnectionId);
  const textCache = new Map<string, Promise<WorkspaceTextResource>>();
  const imageCache = new Map<string, Promise<string | null>>();
  const fetchText = (path: string) => {
    let p = textCache.get(path);
    if (!p) {
      p = reader.readTextResource(path, {
        maxBytes: MAX_HTML_PREVIEW_RESOURCE_BYTES,
        signal,
      });
      textCache.set(path, p);
    }
    return p;
  };
  const fetchImage = (path: string) => {
    let p = imageCache.get(path);
    if (!p) {
      p = reader.readImage(path, signal);
      imageCache.set(path, p);
    }
    return p;
  };

  // Query stylesheets and scripts together in DOM order so warning ordering is
  // deterministic regardless of which async read finishes first.
  const textResourceEls = Array.from(
    doc.querySelectorAll('link[rel~="stylesheet"][href], script[src]')
  );
  // readImage only supports image formats, so don't claim video/audio support here.
  const mediaEls = Array.from(doc.querySelectorAll('img[src], picture source[src]'));

  const [warningEntries] = await Promise.all([
    Promise.all(
      textResourceEls.map(async (el): Promise<WarningEntry | null> => {
        const isStylesheet = el.tagName.toLowerCase() === 'link';
        const attrName = isStylesheet ? 'href' : 'src';
        const rawRef = el.getAttribute(attrName);
        if (!rawRef) return null;
        const resolved = resolveWorkspaceResourcePath({
          workspacePath,
          containingFilePath,
          resourcePath: rawRef,
        });
        if (!resolved) return null;

        const resource = await fetchText(resolved);
        if (signal?.aborted) return null;
        if (resource.kind === 'too-large') {
          el.remove();
          return {
            resolvedPath: resolved,
            message: previewResourceWarning(rawRef, resource.totalSize),
          };
        }
        if (resource.kind !== 'loaded') return null;

        if (isStylesheet) {
          const inlined = await inlineCssUrls(
            resource.content,
            resolved,
            workspacePath,
            fetchImage
          );
          if (signal?.aborted) return null;
          pointAtPreviewSource(el, 'stylesheet', inlined);
        } else {
          pointAtPreviewSource(el, 'script', resource.content);
        }
        return null;
      })
    ),
    Promise.all(
      mediaEls.map(async (el) => {
        const src = el.getAttribute('src');
        if (!src) return;
        const resolved = resolveWorkspaceResourcePath({
          workspacePath,
          containingFilePath,
          resourcePath: src,
        });
        if (!resolved) return;
        const dataUrl = await fetchImage(resolved);
        if (!signal?.aborted && dataUrl) el.setAttribute('src', dataUrl);
      })
    ),
  ]);

  const warnings: string[] = [];
  const seenSkipped = new Set<string>();
  for (const entry of warningEntries) {
    if (!entry || seenSkipped.has(entry.resolvedPath)) continue;
    seenSkipped.add(entry.resolvedPath);
    warnings.push(entry.message);
  }

  // Inject the link-intercept script at the end of <body>.
  const interceptor = doc.createElement('script');
  interceptor.textContent = LINK_INTERCEPT_SCRIPT;
  (doc.body ?? doc.documentElement).appendChild(interceptor);

  return {
    html: '<!DOCTYPE html>\n' + doc.documentElement.outerHTML,
    warnings,
  };
}

async function inlineCssUrls(
  css: string,
  cssFilePath: string,
  workspacePath: string | undefined,
  fetchImage: (path: string) => Promise<string | null>
): Promise<string> {
  const urlPattern = /url\(\s*(['"]?)([^'"()]+)\1\s*\)/g;
  const replacements = await Promise.all(
    Array.from(css.matchAll(urlPattern), async (match) => {
      const rawUrl = match[2]?.trim();
      if (!rawUrl) return null;

      const resolved = resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: cssFilePath,
        resourcePath: rawUrl,
      });
      if (!resolved) return null;

      const dataUrl = await fetchImage(resolved);
      return dataUrl ? { from: match[0], to: `url("${dataUrl}")` } : null;
    })
  );

  return replacements.reduce((nextCss, replacement) => {
    return replacement ? nextCss.replace(replacement.from, replacement.to) : nextCss;
  }, css);
}
