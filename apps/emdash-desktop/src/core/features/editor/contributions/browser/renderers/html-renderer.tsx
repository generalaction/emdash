import { Alert } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';
import { HTML_EXTS } from '@core/features/editor/api/browser/renderers/fileKind';
import { resolveWorkspaceResourcePath } from '@core/features/editor/api/browser/renderers/workspace-resource-path';
import { createWorkspaceResourceReader } from '@core/features/editor/api/browser/renderers/workspace-resource-read';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { useWorkspace } from '@core/features/workbench/api/browser/task-composition-context';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import { previewSourceUrl } from './preview-source-url';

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
export const MAX_HTML_PREVIEW_TOTAL_BYTES = 8 * 1024 * 1024;
export const HTML_PREVIEW_DEBOUNCE_MS = 150;
const RESOURCE_BATCH_SIZE = 4;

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

function previewBudgetWarning(path: string): string {
  const limit = MAX_HTML_PREVIEW_TOTAL_BYTES / (1024 * 1024);
  return `Skipped “${path}” because the preview exceeded the ${limit} MiB total resource limit. Updates on the next HTML change.`;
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
          role="note"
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

type ResolvedTextOutcome =
  | { kind: 'loaded'; dataUrl: string; hasUnsupportedModuleFeatures: boolean }
  | { kind: 'too-large'; totalSize: number }
  | { kind: 'budget-exceeded' }
  | { kind: 'unavailable' };

const RELATIVE_MODULE_IMPORT_RE =
  /(?:^|[^\w$])(?:(?:import|from)\s*['"]|import\s*\(\s*['"`])(?:\.\.?\/|\/)/;
const IMPORT_META_URL_RE = /(?:^|[^\w$])import\s*\.\s*meta\s*\.\s*url\b/;
const PREVIEW_MODULE_IMPORTS_WARNING =
  'Module scripts with relative imports or import.meta.url are not supported in the HTML preview.';

function isModuleScript(el: Element): boolean {
  return (
    el.tagName.toLowerCase() === 'script' &&
    el.getAttribute('type')?.trim().toLowerCase() === 'module'
  );
}

function usesUnsupportedModuleFeatures(source: string): boolean {
  return RELATIVE_MODULE_IMPORT_RE.test(source) || IMPORT_META_URL_RE.test(source);
}

type TextResourceRef = {
  el: Element;
  kind: 'stylesheet' | 'script';
  attrName: 'href' | 'src';
  rawRef: string;
  resolved: string;
  cacheKey: string;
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
  const imageCache = new Map<string, Promise<string | null>>();
  const fetchImage = (path: string) => {
    let p = imageCache.get(path);
    if (!p) {
      p = reader.readImage(path, signal);
      imageCache.set(path, p);
    }
    return p;
  };

  // Query stylesheets and scripts together in DOM order so budget enforcement
  // and warning ordering are deterministic regardless of async completion order.
  const textResourceEls = Array.from(
    doc.querySelectorAll('link[rel~="stylesheet"][href], script[src]')
  );
  const textRefs: TextResourceRef[] = [];
  const uniqueTextResources: Array<{
    cacheKey: string;
    kind: 'stylesheet' | 'script';
    resolved: string;
  }> = [];
  const seenUnique = new Set<string>();
  for (const el of textResourceEls) {
    const kind = el.tagName.toLowerCase() === 'link' ? 'stylesheet' : 'script';
    const attrName = kind === 'stylesheet' ? 'href' : 'src';
    const rawRef = el.getAttribute(attrName);
    if (!rawRef) continue;
    const resolved = resolveWorkspaceResourcePath({
      workspacePath,
      containingFilePath,
      resourcePath: rawRef,
    });
    if (!resolved) continue;
    const cacheKey = `${kind}\0${resolved}`;
    textRefs.push({ el, kind, attrName, rawRef, resolved, cacheKey });
    if (!seenUnique.has(cacheKey)) {
      seenUnique.add(cacheKey);
      uniqueTextResources.push({ cacheKey, kind, resolved });
    }
  }

  // readImage only supports image formats, so don't claim video/audio support here.
  const mediaEls = Array.from(doc.querySelectorAll('img[src], picture source[src]'));
  const mediaPromise = Promise.all(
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
  );

  // Read and encode each unique text resource at most once per render, latching
  // once a resource would cross the per-render total budget so nothing after it
  // is read, inlined, or run.
  const outcomes = new Map<string, ResolvedTextOutcome>();
  let acceptedBytes = 0;
  let budgetExceeded = false;
  for (let i = 0; i < uniqueTextResources.length; i += RESOURCE_BATCH_SIZE) {
    if (signal?.aborted) break;
    const batch = uniqueTextResources.slice(i, i + RESOURCE_BATCH_SIZE);
    if (budgetExceeded || acceptedBytes >= MAX_HTML_PREVIEW_TOTAL_BYTES) {
      budgetExceeded = true;
      for (const item of batch) outcomes.set(item.cacheKey, { kind: 'budget-exceeded' });
      continue;
    }
    const fetched = await Promise.all(
      batch.map((item) =>
        reader.readTextResource(item.resolved, {
          maxBytes: MAX_HTML_PREVIEW_RESOURCE_BYTES,
          signal,
        })
      )
    );
    if (signal?.aborted) break;
    for (let j = 0; j < batch.length; j += 1) {
      const item = batch[j]!;
      if (budgetExceeded) {
        outcomes.set(item.cacheKey, { kind: 'budget-exceeded' });
        continue;
      }
      const resource = fetched[j]!;
      if (resource.kind === 'too-large') {
        outcomes.set(item.cacheKey, resource);
        continue;
      }
      if (resource.kind !== 'loaded') {
        outcomes.set(item.cacheKey, { kind: 'unavailable' });
        continue;
      }
      if (acceptedBytes + resource.totalSize > MAX_HTML_PREVIEW_TOTAL_BYTES) {
        budgetExceeded = true;
        outcomes.set(item.cacheKey, { kind: 'budget-exceeded' });
        continue;
      }
      acceptedBytes += resource.totalSize;
      const source =
        item.kind === 'stylesheet'
          ? await inlineCssUrls(resource.content, item.resolved, workspacePath, fetchImage)
          : resource.content;
      if (signal?.aborted) break;
      const dataUrl = previewSourceUrl(
        item.kind === 'stylesheet' ? 'text/css' : 'text/javascript',
        source
      );
      outcomes.set(item.cacheKey, {
        kind: 'loaded',
        dataUrl,
        hasUnsupportedModuleFeatures:
          item.kind === 'script' && usesUnsupportedModuleFeatures(resource.content),
      });
    }
  }

  await mediaPromise;
  if (signal?.aborted) return { html: rawHtml, warnings: [] };

  const warnings: string[] = [];
  const seenSkipped = new Set<string>();
  let warnUnsupportedModule = false;
  for (const ref of textRefs) {
    const outcome = outcomes.get(ref.cacheKey);
    if (!outcome || outcome.kind === 'unavailable') continue;
    if (outcome.kind === 'loaded') {
      ref.el.setAttribute(ref.attrName, outcome.dataUrl);
      ref.el.removeAttribute('integrity');
      if (isModuleScript(ref.el) && outcome.hasUnsupportedModuleFeatures) {
        warnUnsupportedModule = true;
      }
      continue;
    }
    ref.el.remove();
    if (seenSkipped.has(ref.resolved)) continue;
    seenSkipped.add(ref.resolved);
    warnings.push(
      outcome.kind === 'too-large'
        ? previewResourceWarning(ref.rawRef, outcome.totalSize)
        : previewBudgetWarning(ref.rawRef)
    );
  }

  if (!warnUnsupportedModule) {
    for (const el of Array.from(doc.querySelectorAll('script:not([src])'))) {
      if (isModuleScript(el) && usesUnsupportedModuleFeatures(el.textContent ?? '')) {
        warnUnsupportedModule = true;
        break;
      }
    }
  }
  if (warnUnsupportedModule) {
    warnings.push(PREVIEW_MODULE_IMPORTS_WARNING);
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
