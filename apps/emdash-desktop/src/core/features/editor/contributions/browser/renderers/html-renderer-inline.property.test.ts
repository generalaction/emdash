// @vitest-environment jsdom
// Law of the HTML file preview's processing: the link interceptor posts relative hrefs to the host
// and ignores scheme (`https:`, `mailto:`), protocol-relative (`//host/x`) and `#fragment` hrefs.
//
// Guards no shipped fix. 1044983917 (escape inlined `</script>`/`</style>`, skip `//` links) and
// efa186218b (inline CSS url(), clear the spinner) fixed the HTML preview inside the PR that
// added it (#1943), before it merged, so they are not claimed.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { buildHtmlPreview } from './html-renderer';

vi.mock('@core/features/editor/api/browser/renderers/workspace-resource-read', () => ({
  // The page below references no resource.
  createWorkspaceResourceReader: () => ({}),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({}),
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({}),
}));

const WORKSPACE = '/ws';
const DOCUMENT = '/ws/index.html';

const hrefs = fc.oneof(
  fc.constantFrom('https://example.com/x', 'mailto:a@b.c', 'HTTP://x', 'data:text/plain,x'),
  fc.constantFrom('//cdn.example.com/x', '//x', '//'),
  fc.constantFrom('#', '#top', '#a/b'),
  fc.constantFrom('page.html', './a/b.html', '../up.html', '/root.html', '?q=1', 'a:b/c.html')
);

function isExternal(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#');
}

describe('buildHtmlPreview properties', () => {
  it('the link interceptor posts relative hrefs and ignores scheme, // and # hrefs', async () => {
    const { html } = await buildHtmlPreview(
      '<!DOCTYPE html><html><body><a href="x.html">x</a></body></html>',
      DOCUMENT,
      WORKSPACE,
      undefined
    );
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const scripts = parsed.querySelectorAll('script');
    const interceptor = scripts[scripts.length - 1]!.textContent ?? '';

    const handlers = new Map<string, (event: unknown) => void>();
    const posted: unknown[] = [];
    const fakeDocument = {
      addEventListener: (type: string, handler: (event: unknown) => void) => {
        handlers.set(type, handler);
      },
    };
    const fakeParent = { postMessage: (message: unknown) => posted.push(message) };
    // Run the interceptor exactly as emitted, with `document` and `parent` bound to fakes.
    const install = (0, eval)(`(function (document, parent) {\n${interceptor}\n})`) as (
      document: typeof fakeDocument,
      parent: typeof fakeParent
    ) => void;
    install(fakeDocument, fakeParent);
    const click = handlers.get('click');
    expect(click).toBeDefined();

    fc.assert(
      fc.property(hrefs, (href) => {
        posted.length = 0;
        let prevented = false;
        const anchor = { getAttribute: (name: string) => (name === 'href' ? href : null) };
        click!({
          target: { closest: () => anchor },
          preventDefault: () => {
            prevented = true;
          },
        });
        const intercepted = !isExternal(href);
        expect(prevented).toBe(intercepted);
        expect(posted).toEqual(intercepted ? [{ type: 'emdash-html-link', href }] : []);
      })
    );
  });
});
