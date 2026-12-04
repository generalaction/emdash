// @vitest-environment jsdom
// Laws of the HTML file preview's processing:
//
// 1. Every workspace script and stylesheet the page references is inlined intact, inside its
//    own element: after the processed HTML is parsed again (as the preview iframe does), each
//    referenced element still exists, carries exactly the file's text, and no text from a file
//    leaks out into the page, whatever the file contains (`</script>`, `</style>`, `<!--`, ...).
// 2. The link interceptor posts relative hrefs to the host and ignores scheme (`https:`,
//    `mailto:`), protocol-relative (`//host/x`) and `#fragment` hrefs.
//
// Guards no shipped fix. 1044983917 (escape inlined `</script>`/`</style>`, skip `//` links) and
// efa186218b (inline CSS url(), clear the spinner) fixed the HTML preview inside the PR that
// added it (#1943), before it merged, so they are not claimed.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { processHtmlForPreview } from './html-renderer';

const files = vi.hoisted(() => new Map<string, string>());

vi.mock('@core/features/editor/api/browser/renderers/workspace-resource-read', () => ({
  createWorkspaceResourceReader: () => ({
    readTextResource: async (path: string) => {
      const content = files.get(path);
      return content === undefined
        ? { kind: 'unavailable' }
        : { kind: 'loaded', content, totalSize: content.length };
    },
    readImage: async () => null,
  }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({}),
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({}),
}));

const WORKSPACE = '/ws';
const DOCUMENT = '/ws/index.html';

// Resource text biased toward the sequences that end or open elements in raw-text parsing.
const resourceText = fc.string({
  unit: fc.oneof(
    { weight: 3, arbitrary: fc.constantFrom('</script>', '</style>', '</SCRIPT >', '<!--', '-->') },
    { weight: 2, arbitrary: fc.constantFrom('<script>', '<p id="leak">', '"', "'", '\n', ' ') },
    { weight: 2, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) }
  ),
  maxLength: 8,
});

type Resource = { kind: 'script' | 'stylesheet'; content: string };
const resources = fc.array(
  fc.record({
    kind: fc.constantFrom('script' as const, 'stylesheet' as const),
    content: resourceText,
  }),
  { minLength: 1, maxLength: 4 }
);

function decodeDataUrl(url: string | null): string | undefined {
  if (!url?.startsWith('data:')) return undefined;
  const [, base64] = url.split(';base64,');
  const binary = atob(base64 ?? '');
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

/** The text an element carries in the preview: its data: URL source, or inline text. */
function carriedText(el: Element): string | undefined {
  const attr = el.tagName === 'LINK' ? 'href' : 'src';
  return (
    decodeDataUrl(el.getAttribute(attr)) ??
    (el.getAttribute(attr) ? undefined : (el.textContent ?? ''))
  );
}

const hrefs = fc.oneof(
  fc.constantFrom('https://example.com/x', 'mailto:a@b.c', 'HTTP://x', 'data:text/plain,x'),
  fc.constantFrom('//cdn.example.com/x', '//x', '//'),
  fc.constantFrom('#', '#top', '#a/b'),
  fc.constantFrom('page.html', './a/b.html', '../up.html', '/root.html', '?q=1', 'a:b/c.html')
);

function isExternal(href: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#');
}

describe('processHtmlForPreview properties', () => {
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

  it(
    'inlines each referenced script and stylesheet intact inside its own element',
    { timeout },
    async () => {
      await fc.assert(
        fc.asyncProperty(resources, async (list: Resource[]) => {
          files.clear();
          const tags = list.map((resource, index) => {
            const name = `r${index}.${resource.kind === 'script' ? 'js' : 'css'}`;
            files.set(`${WORKSPACE}/${name}`, resource.content);
            return resource.kind === 'script'
              ? `<script data-r="${index}" src="${name}"></script>`
              : `<link data-r="${index}" rel="stylesheet" href="${name}">`;
          });
          const raw = `<!DOCTYPE html><html><head>${tags.join('')}</head><body><p id="after">after</p></body></html>`;

          const html = await processHtmlForPreview(raw, DOCUMENT, WORKSPACE, undefined);
          const parsed = new DOMParser().parseFromString(html, 'text/html');

          for (const [index, resource] of list.entries()) {
            const el = parsed.querySelector(`[data-r="${index}"]`);
            expect(el, `resource ${index} element`).not.toBeNull();
            expect(carriedText(el!)).toBe(resource.content);
          }
          expect(parsed.getElementById('leak')).toBeNull();
          expect(parsed.getElementById('after')?.parentElement?.tagName).toBe('BODY');
          // Exactly the referenced scripts plus the link interceptor.
          const scriptCount = list.filter((resource) => resource.kind === 'script').length;
          expect(parsed.querySelectorAll('script')).toHaveLength(scriptCount + 1);
        }),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    }
  );

  it('the link interceptor posts relative hrefs and ignores scheme, // and # hrefs', async () => {
    const html = await processHtmlForPreview(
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
